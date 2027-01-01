import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { duplexPair, Readable } from "node:stream";
import {
  type FakeContainer,
  FakeDocker,
  type FakeFile,
  type FakeRun,
  fakeDialStdio,
} from "@opscrew/connector-docker/testing";
import {
  COMPOSE_PROJECT_LABEL,
  COMPOSE_SERVICE_LABEL,
  type PinnedRequest,
  type PinnedStream,
  portainerClient,
} from "@opscrew/connector-portainer";
import type {
  ApprovalDecision,
  ApprovalHandler,
  ApprovalRequest,
  AppServer,
  Clock,
  CloudProviderDefinition,
  CommandResult,
  FetchLike,
  IacApplyResult,
  IacApproval,
  IacEngine,
  IacInitOptions,
  IacRunOptions,
  PlanSummary,
  RemoteExec,
  ResourceChange,
  ResourceMove,
  ServerSnapshotApi,
  StreamRunner,
} from "@opscrew/contracts";
import {
  ApprovalGate,
  CostLedger,
  closedTest,
  MemoryApprovalStore,
  MemoryAuditLog,
  ProjectStateStore,
  Redactor,
  resolveProjectPaths,
} from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import {
  ambiguousMoves,
  followMoves,
  IMAGES,
  MOVE_WAITING,
  type MoveStatement,
  moveStatements,
  sharedResources,
} from "@opscrew/iac-templates";
import {
  type CloudProvider,
  CloudProviderSchema,
  type DeployPlan,
  DeployPlanSchema,
  isCloudProvider,
  writeArtifact,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, cloudProvider } from "@opscrew/providers";
import type { PhaseDeps } from "../context";
import { ensureLocalOriginMtlsValues } from "../provision/origin-tls";
import type { PortainerServices } from "../provision/types";
import { isMaintenanceWindowRequest } from "../retarget/texts";
import type { RetargetGitHubApi, RetargetServices } from "../retarget/types";
import { ensureDeployKey, ensureStatePassphrase, isNewServerRepairRequest } from "../shared";
import { generatedValuesFile } from "../shared/app-secrets";
import { CLOSED_READ_PAGE, CLOSED_READ_PRESENT } from "../shared/closed";
import { doEuCatalog, euCatalog, makeRequirements, writeArchitecture } from "./catalog";
import {
  createProject,
  FakeGitHub,
  fakeCloudflare,
  HOST_KEY,
  opscrewRecord,
  projectRunner,
  SERVER_IPV4,
  SERVER_IPV6,
  testPlan,
} from "./deploy";
import { MemoryReporter, ScriptedRunner } from "./deps";
import { FakeFirewalls, fakeWantedFirewall } from "./firewalls";
import {
  ACME_TOKEN,
  EDGE_KEY,
  EDGE_ORIGIN_TOKEN,
  edgeAttributes,
  FakeCertificateHost,
  FakeEdgeApi,
  type MoveEdgeKind,
  moveEdgeOf,
} from "./move-edge";
import { firstAppLook } from "./other-apps";
import { type FakePortainer, fakeCertificate, fakePortainer } from "./portainer";
import type { PromotedWorkflow } from "./registry";
import { noProviderSchemas, plainStateResources } from "./state";

export { HOST_KEY, SERVER_IPV4 as OLD_IPV4, SERVER_IPV6 as OLD_IPV6 };

export const DOMAIN = "shop.example.com";
export const APP = "shop";
/** The Stripe key the user supplies through OPSCREW_APP_ENV_FILE (synthetic). */
export const STRIPE = fakeSecret("stripe-live-key");
/** The tokens in the harness's environment, by their variable (synthetic). */
export const TOKENS = {
  HCLOUD_TOKEN: fakeSecret("hcloud-token"),
  DIGITALOCEAN_TOKEN: fakeSecret("digitalocean-token"),
  CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"),
};

/** Each cloud provider's `fact(definition)`, by its id. */
function byProvider<T>(fact: (provider: CloudProviderDefinition) => T): Record<CloudProvider, T> {
  return Object.fromEntries(CLOUD_PROVIDERS.map((p) => [p.id, fact(p)])) as Record<
    CloudProvider,
    T
  >;
}

/** What the fake engine creates for a new server, per provider: its sample new server. */
export const NEW_SERVERS = byProvider(({ samples }) => ({ ...samples.newServer }));
/** The app's server's id before a move, per provider: its sample server's. */
export const OLD_IDS = byProvider(({ samples }) => samples.server.id);

/** Everything the fakes saw, in order: the trail SC-502 is checked on. */
export type MoveEvent =
  | {
      type: "approval";
      kind: ApprovalRequest["kind"];
      title: string;
      planHash?: string;
      allowDestroy?: boolean;
      confirmation?: string;
      approved: boolean;
    }
  | { type: "confirm"; name: string; resources: number }
  | { type: "init"; modules: string }
  | { type: "plan"; hash: string; vars: string }
  | {
      type: "apply";
      hash: string;
      deletes: string[];
      creates: string[];
      updates: string[];
      moves: number;
    }
  | { type: "remote"; host: string; op: string }
  | { type: "scp"; from: string; to: string }
  | { type: "secret"; name: string }
  /** A run of the deploy workflow: a build of `ref`, or the deploy of an image's `digest`. */
  | { type: "dispatch"; ref: string; digest?: string }
  | { type: "snapshot"; serverId: string }
  | { type: "fetch"; url: string }
  | { type: "resolve"; host: string }
  /** A call of a provider connector's firewalls (`sync <name>`, `remove <name>`). */
  | { type: "firewall"; op: string }
  /** A server cancelled through its provider's connector (ADR 0029, D10). */
  | { type: "cancel"; serverId: string }
  /** Addresses taken out of the state. */
  | { type: "state-rm"; addresses: string[] };

type ModuleName = "server" | "server_previous";

interface FakeServer {
  id: string;
  provider: CloudProvider;
  ipv4: string;
  ipv6: string;
  protected: boolean;
}

/** The cloud provider of each server module, by the module's folder name. */
const MODULE_PROVIDER: Readonly<Record<string, CloudProvider>> = Object.fromEntries(
  CLOUD_PROVIDERS.map(({ id, terraform }) => [terraform.module.name, id as CloudProvider]),
);

/** Each provider's server-module resources (type and name), in the order of its `main.tf`. */
const RESOURCES = byProvider(({ terraform }) =>
  [...(terraform.module.files["main.tf"] ?? "").matchAll(/^resource "(\w+)" "(\w+)"/gm)].map(
    (m) => [m[1] as string, m[2] as string] as const,
  ),
);
/** The resource type (and resource name, when `<type>.<name>`) of each provider's server. */
const SERVER_SPEC = byProvider(({ terraform }) => {
  const [type, name] = terraform.serverResourceType.split(".");
  return [type as string, name ?? "this"] as const;
});
/** The resource type of each provider's server. */
const SERVER_TYPE = byProvider(
  ({ terraform }) => terraform.serverResourceType.split(".")[0] as string,
);
/** Whether `provider`'s server module turns delete protection on (Hetzner's). */
function deleteProtected(provider: CloudProvider): boolean {
  return cloudProvider(provider).terraform.deleteProtectionVariable;
}
/** Each provider's Terraform provider, as an engine names it in a plan. */
const REGISTRY = byProvider(({ terraform }) =>
  terraform.builtinOnly
    ? "terraform.io/builtin/terraform"
    : `registry.opentofu.org/${terraform.provider.source.toLowerCase()}`,
);

/**
 * The resources each provider's servers share (its `extraShared`: the deploy key, an app tag): in
 * the root when the app's own server isn't on that provider, else in that server's module.
 */
const SHARED = byProvider(({ id }) => new Set(sharedResources(id as CloudProvider)));
const isShared = (provider: CloudProvider, resource: readonly [string, string]): boolean =>
  SHARED[provider].has(resource.join("."));

/** True for the resource that is the server itself. */
const isServer = (provider: CloudProvider, [type]: readonly [string, string]): boolean =>
  type === SERVER_TYPE[provider];

interface FakeConfig {
  modules: Map<ModuleName, CloudProvider>;
  moved?: [ModuleName, ModuleName];
  dns?: ModuleName;
  /** The DNS module points at an address side's variable (`server` or `previous_server`). */
  dnsVariable?: string;
  /** The server a third-party edge sends visitors to, or its records lead to. */
  edge?: ModuleName;
  live?: ModuleName;
  variables: Set<string>;
  /** The root's own resources (`resource "<type>" "<name>"`), by address. */
  root: Set<string>;
  /** Every `moved` block, the root's and its modules' own, with absolute addresses. */
  moves: MoveStatement[];
  /** `module.server` is given the root's key instead of making its own. */
  borrows: boolean;
}

/** Reads the rendered root module the way an engine would see it (modules, moved, DNS, outputs). */
async function readConfig(dir: string): Promise<FakeConfig> {
  const main = await readFile(join(dir, "main.tf"), "utf8");
  const outputs = await readFile(join(dir, "outputs.tf"), "utf8");
  const variables = await readFile(join(dir, "variables.tf"), "utf8");
  const modules = new Map<ModuleName, CloudProvider>();
  for (const m of main.matchAll(
    /module "(server|server_previous)" \{\s*source\s*=\s*"\.\.\/modules\/([a-z-]+)"/g,
  )) {
    const provider = MODULE_PROVIDER[m[2] as string];
    if (provider === undefined) throw new Error(`unknown module source ${m[2]}`);
    modules.set(m[1] as ModuleName, provider);
  }
  const moved = /moved \{\s*from\s*=\s*module\.(\w+)\s*to\s*=\s*module\.(\w+)/.exec(main);
  const dns = /module "dns" \{[\s\S]*?ipv4\s*=\s*module\.(\w+)\.ipv4_address/.exec(main);
  const dnsVariable = /module "dns" \{[\s\S]*?ipv4\s*=\s*var\.((?:previous_)?server)_ipv4/.exec(
    main,
  );
  const edge = /module "edge" \{[^}]*?module\.(server(?:_previous)?)\.ipv4_address/.exec(main);
  const live = /output "server_ipv4" \{\s*value\s*=\s*module\.(\w+)\./.exec(outputs);
  return {
    modules,
    ...(moved ? { moved: [moved[1] as ModuleName, moved[2] as ModuleName] } : {}),
    ...(dns ? { dns: dns[1] as ModuleName } : {}),
    ...(dnsVariable?.[1] !== undefined ? { dnsVariable: dnsVariable[1] } : {}),
    ...(edge ? { edge: edge[1] as ModuleName } : {}),
    ...(live ? { live: live[1] as ModuleName } : {}),
    variables: new Set([...variables.matchAll(/variable "(\w+)"/g)].map((v) => v[1] as string)),
    root: new Set([...main.matchAll(/^resource "(\w+)" "(\w+)"/gm)].map((m) => `${m[1]}.${m[2]}`)),
    moves: await moveStatements([main], async (source) => {
      const folder = join(dir, source);
      const files = (await readdir(folder)).filter((file) => file.endsWith(".tf"));
      return Promise.all(files.map((file) => readFile(join(folder, file), "utf8")));
    }),
    borrows: /^module "server" \{$[^}]*?^ {2}ssh_key_id\s/m.test(main),
  };
}

/** Refuses what an engine's plan refuses (and its `validate` doesn't): two moves of one address. */
function requireClearMoves({ moves }: FakeConfig): void {
  const [address] = ambiguousMoves(moves);
  if (address === undefined) return;
  throw new Error(
    `Error: Ambiguous move statements\n\nTwo moved blocks name ${address}: ${moves
      .filter(({ from, to }) => from === address || to === address)
      .map(({ from, to }) => `${from} to ${to}`)
      .join(", ")}`,
  );
}

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** What applying a plan does to the fake state. */
interface Effect {
  serial: number;
  moves: [ModuleName, ModuleName][];
  creates: [ModuleName, CloudProvider][];
  destroys: ModuleName[];
  /** It deletes what another provider's module left at an address that is made anew (105). */
  clears?: boolean;
  /** Providers whose shared resources leave the root: into `module.server`, or deleted. */
  unshares: CloudProvider[];
  /** It makes a key of the same name while the old one is still there: a provider refuses that. */
  twice?: string;
  unprotects: ModuleName[];
  dnsTo?: string;
  edgeTo?: string;
  changes: ResourceChange[];
  moved: ResourceMove[];
  planJson: unknown;
}

function change(
  module: ModuleName,
  provider: CloudProvider,
  [type, name]: readonly [string, string],
  action: ResourceChange["action"],
): ResourceChange {
  return {
    address: `module.${module}.${type}.${name}`,
    type,
    name,
    provider: REGISTRY[provider],
    action,
  };
}

/**
 * IaC engine fake that keeps a state of server modules and reads the rendered root module: a
 * `moved` block renames a module, a module missing from the state is created, a module missing
 * from the configuration is deleted, `*delete_protection=false` turns a Hetzner server's
 * protection off, and the DNS module follows the configured server. Applies enforce the hash,
 * `allowDestroy`, delete protection and stale plans like the real engines; planning a module
 * that was not initialised, or a variable the root does not declare, fails as they would.
 */
export class FakeMoveEngine implements IacEngine {
  readonly info = { name: "tofu" as const, version: "1.13.1", binary: "/fake/tofu" };
  readonly state: {
    servers: Partial<Record<ModuleName, FakeServer>>;
    dns?: string;
    /** The server a third-party edge's origin is, or its records lead to (by its id). */
    edge?: string;
    serial: number;
    /** Root outputs as the last successful apply recorded them (what `output` reads, like tofu). */
    outputs: Record<string, unknown>;
  };
  /** Returns a failure log for an apply, e.g. to make the DNS switch fail. */
  failApply: ((effect: Effect) => string | undefined) | undefined;
  /** Throws from `plan` (e.g. a simulated interruption). */
  failPlan: ((effect: Effect) => Error | undefined) | undefined;
  /** Replaces the plan JSON (e.g. to fail a security policy). */
  planJsonFor: ((effect: Effect) => unknown) | undefined;
  /** Edits a computed plan (e.g. a delete that appears after the preview). */
  tamper: ((effect: Effect) => void) | undefined;
  readonly plans: { hash: string; effect: Effect }[] = [];
  /** Hashes of the plans applied, in order. */
  readonly applied: string[] = [];
  #installed = new Set<string>();
  #effects = new Map<string, Effect>();
  /**
   * Ids of servers their provider deleted: the state still lists them, and a plan's own look at the
   * provider drops them, so it neither changes nor deletes one.
   */
  readonly gone = new Set<string>();
  /** False after a plan made with `-refresh=false`: it takes the state's word, and drops none. */
  #refreshed = true;
  /** What an apply that stopped had made at `module.server` besides the server, with its provider. */
  strays: { provider: CloudProvider; resource: readonly [string, string] }[] = [];
  /**
   * The app's other servers that the root module no longer has: the state still holds each one's
   * resources, so a plan deletes them, but not a server its provider deleted (`gone`).
   */
  extras: { name: string; provider: CloudProvider; gone: boolean }[] = [];
  /** Providers whose shared resources the root itself holds: {@link addExtra} sets it. */
  readonly #rooted = new Set<CloudProvider>();
  /** True for a token of another account or project: a look at the provider finds none of it. */
  unseen = false;
  /** Fails a look at the provider (a refresh-only plan). */
  failLook: Error | undefined;
  /** The state file, when what `stateRemove` took out is kept in it, so a copy put back has it. */
  stateFile: string | undefined;
  /** Addresses `stateRemove` took out of the state; they go with their module. */
  #out: ReadonlySet<string> = new Set();
  #counter = 0;

  constructor(
    readonly events: MoveEvent[],
    readonly options: {
      from: CloudProvider;
      dns: boolean;
      edge?: { id: string; kind: MoveEdgeKind } | undefined;
    },
  ) {
    const old: FakeServer = {
      id: OLD_IDS[options.from],
      provider: options.from,
      ipv4: SERVER_IPV4,
      ipv6: SERVER_IPV6,
      protected: deleteProtected(options.from),
    };
    this.state = {
      servers: { server: old },
      ...(options.dns ? { dns: old.id } : {}),
      ...(options.edge === undefined ? {} : { edge: old.id }),
      serial: 0,
      // What `opscrew provision` applied: the root module without a move layout.
      outputs: outputsOf(
        {
          modules: new Map<ModuleName, CloudProvider>([["server", options.from]]),
          live: "server",
          variables: new Set(),
        },
        { server: old },
        options.dns || options.edge !== undefined,
      ),
    };
  }

  /**
   * The app has the extra server `name`, which the root module no longer has. Its provider's shared
   * key is in the module of the app's own server there (during a move, the old one's), or in the
   * root without one (`atRoot` says so where the servers alone can't).
   */
  addExtra(
    extra: { name: string; provider: CloudProvider; gone: boolean },
    atRoot?: boolean,
  ): void {
    this.extras = [...this.extras, extra];
    const { server, server_previous: previous } = this.state.servers;
    if (atRoot ?? (previous ?? server)?.provider !== extra.provider) {
      this.#rooted.add(extra.provider);
    }
  }

  /**
   * The app has a server at `provider` that stays in its plan, and its own server was somewhere
   * else: the root holds what they share there.
   */
  holdAtRoot(provider: CloudProvider): void {
    this.#rooted.add(provider);
  }

  /** What the root itself holds in the state: `<type>.<name>`, with its provider. */
  #rootResources(file = this.stateFile) {
    const forgotten = this.#forgotten(file);
    return [...this.#rooted].flatMap((provider) =>
      RESOURCES[provider]
        .filter((resource) => isShared(provider, resource))
        .map((resource) => ({ address: resource.join("."), resource, provider }))
        .filter(({ address }) => !forgotten.has(address)),
    );
  }

  /** The resources module `m` on `provider` has of its own: without those the root holds. */
  #ownResources(m: ModuleName, provider: CloudProvider): (readonly [string, string])[] {
    const root = new Set(this.#rootResources().map(({ address }) => address));
    return RESOURCES[provider].filter(
      (resource) => m !== "server" || !root.has(resource.join(".")),
    );
  }

  /**
   * Where DNS points: the server whose id it holds, or the address of a side that is the user's
   * own server or Portainer.
   */
  dnsServer(): Pick<FakeServer, "ipv4"> | undefined {
    const dns = this.state.dns;
    const server = Object.values(this.state.servers).find((s) => s?.id === dns);
    return server ?? (dns?.includes(".") ? { ipv4: dns } : undefined);
  }

  /** The server a third-party edge's origin is in the state, or its records lead to. */
  edgeServer(): Pick<FakeServer, "ipv4"> | undefined {
    return Object.values(this.state.servers).find((s) => s?.id === this.state.edge);
  }

  async init(dir: string, _options?: IacInitOptions): Promise<void> {
    const config = await readConfig(dir);
    this.#installed = new Set([...config.modules].map(([m, p]) => `${m}:${p}`));
    this.events.push({ type: "init", modules: [...this.#installed].sort().join(",") });
  }

  async validate() {
    return { valid: true, diagnostics: [] };
  }

  #compute(
    config: FakeConfig,
    vars: Record<string, string>,
    env: Record<string, string | undefined> = {},
  ): Effect {
    for (const [m, p] of config.modules) {
      if (!this.#installed.has(`${m}:${p}`)) {
        throw new Error(`Module not installed: module.${m} (run init)`);
      }
    }
    for (const name of Object.keys(vars)) {
      if (!config.variables.has(name)) throw new Error(`Value for undeclared variable ${name}`);
    }
    const servers: Partial<Record<ModuleName, FakeServer>> = { ...this.state.servers };
    const effect: Effect = {
      serial: this.state.serial,
      moves: [],
      creates: [],
      destroys: [],
      unprotects: [],
      changes: [],
      moved: [],
      unshares: [],
      planJson: undefined,
    };
    const details: Record<string, unknown>[] = [];
    if (config.moved) {
      const [from, to] = config.moved;
      const server = servers[from];
      if (server && !servers[to] && config.modules.has(to)) {
        servers[to] = server;
        delete servers[from];
        effect.moves.push([from, to]);
        for (const [type, name] of RESOURCES[server.provider]) {
          effect.moved.push({
            from: `module.${from}.${type}.${name}`,
            to: `module.${to}.${type}.${name}`,
            type,
          });
        }
      }
    }
    for (const [m, provider] of config.modules) {
      const server = servers[m];
      const other = server !== undefined && server.provider !== provider;
      const missing = server !== undefined && !other && this.#serverMissing(m, server);
      if (!server || other || missing) {
        effect.creates.push([m, provider]);
        if (other) this.#deleted(m, server, effect, details);
        for (const resource of missing
          ? [SERVER_SPEC[provider]]
          : this.#ownResources(m, provider)) {
          if (this.#stray(m, provider, resource)) continue;
          const c = change(m, provider, resource, "create");
          effect.changes.push(c);
          details.push({
            address: c.address,
            type: c.type,
            change: { actions: ["create"], before: null, after: {}, after_unknown: { id: true } },
          });
        }
        continue;
      }
      const variable = m === "server" ? "delete_protection" : "previous_delete_protection";
      if (vars[variable] === "false" && server.protected) {
        effect.unprotects.push(m);
        const c = change(m, provider, SERVER_SPEC[provider], "update");
        effect.changes.push(c);
        const before = {
          id: server.id,
          name: APP,
          backups: true,
          delete_protection: true,
          rebuild_protection: true,
        };
        details.push({
          address: c.address,
          type: c.type,
          change: {
            actions: ["update"],
            before,
            after: { ...before, delete_protection: false, rebuild_protection: false },
            after_unknown: {},
          },
        });
      }
    }
    for (const [m, server] of Object.entries(servers) as [ModuleName, FakeServer][]) {
      if (config.modules.has(m)) continue;
      effect.destroys.push(m);
      this.#deleted(m, server, effect, details);
    }
    if (!config.modules.has("server")) {
      for (const { provider, resource } of this.strays) {
        const c = change("server", provider, resource, "delete");
        if (this.#forgotten().has(c.address)) continue;
        effect.clears = true;
        effect.changes.push(c);
        details.push({
          address: c.address,
          type: c.type,
          change: { actions: ["delete"], before: { id: resource[1], name: APP }, after: null },
        });
      }
    }
    for (const { address, resource, extra } of this.#extraResources()) {
      if (extra.gone && this.#refreshed && isServer(extra.provider, resource)) continue;
      const c = { ...change("server", extra.provider, resource, "delete"), address };
      effect.clears = true;
      effect.changes.push(c);
      details.push({
        address,
        type: c.type,
        change: { actions: ["delete"], before: { id: resource[1], name: extra.name }, after: null },
      });
    }
    for (const { address, resource, provider } of this.#rootResources()) {
      if (config.root.has(address)) continue;
      const own = `module.server.${address}[0]`;
      if (!effect.unshares.includes(provider)) effect.unshares.push(provider);
      // Anywhere but at the module's own address, the move saves nothing: it is deleted and made.
      if (followMoves(config.moves, address) === own) {
        effect.moved.push({ from: address, to: own, type: resource[0] });
        continue;
      }
      effect.clears = true;
      effect.changes.push({ ...change("server", provider, resource, "delete"), address });
      details.push({
        address,
        type: resource[0],
        change: { actions: ["delete"], before: { id: resource[1], name: APP }, after: null },
      });
      if (config.modules.get("server") !== provider || config.borrows) continue;
      effect.changes.push({ ...change("server", provider, resource, "create"), address: own });
      effect.twice = own;
    }
    if (
      (config.dns !== undefined || config.dnsVariable !== undefined) &&
      this.state.dns !== undefined
    ) {
      // A side that is an address: what the engine is given as its TF_VAR.
      const target =
        config.dns !== undefined
          ? // A server this plan creates: its address is known after the apply.
            (effect.creates
              .filter(([m]) => m === config.dns)
              .map(([, provider]) => NEW_SERVERS[provider].id)[0] ?? servers[config.dns]?.id)
          : env[`TF_VAR_${config.dnsVariable}_ipv4`];
      // The address of the server the records lead to already: they change only where it differs.
      const led = Object.values(this.state.servers).find((s) => s?.id === this.state.dns);
      const held =
        config.dnsVariable !== undefined && led !== undefined && led.ipv4 === target
          ? env[`TF_VAR_${config.dnsVariable}_ipv6`] === led.ipv6
            ? ["a", "aaaa"]
            : ["a"]
          : [];
      if (target !== undefined && target !== this.state.dns) {
        effect.dnsTo = target;
        for (const name of ["a", "aaaa"].filter((each) => !held.includes(each))) {
          const c: ResourceChange = {
            address: `module.dns.cloudflare_dns_record.${name}`,
            type: "cloudflare_dns_record",
            name,
            provider: "registry.opentofu.org/cloudflare/cloudflare",
            action: "update",
          };
          effect.changes.push(c);
          details.push({
            address: c.address,
            type: c.type,
            change: { actions: ["update"], before: { name: DOMAIN }, after: { name: DOMAIN } },
          });
        }
      }
    }
    const { edge } = this.options;
    if (config.edge !== undefined && edge !== undefined && edge.kind !== "api") {
      const made = effect.creates.find(([m]) => m === config.edge)?.[1];
      const target = made === undefined ? servers[config.edge]?.id : NEW_SERVERS[made].id;
      if (target !== undefined && target !== this.state.edge) {
        effect.edgeTo = target;
        const dnsRecord = edge.id === "gcore" ? "gcore_dns_zone_record" : "bunnynet_dns_record";
        const origin = edge.id === "gcore" ? "gcore_cdn_origingroup" : "bunnynet_pullzone";
        const names =
          edge.kind === "origin"
            ? [[origin, "this"] as const]
            : [[dnsRecord, "a"] as const, [dnsRecord, "aaaa"] as const];
        for (const [type, name] of names) {
          const address = `module.edge.${type}.${name}[0]`;
          effect.changes.push({ address, type, name, provider: edge.id, action: "update" });
          const before = this.edgeServer()?.ipv4 ?? "";
          details.push({
            address,
            type,
            change: {
              actions: ["update"],
              before: edgeAttributes(type, before),
              after: edgeAttributes(type, servers[config.edge]?.ipv4 ?? ""),
            },
          });
        }
      }
    }
    // The firewalls the state wants before the plan, as `output_changes` gives them.
    const firewalls = this.state.outputs.wanted_firewalls;
    effect.planJson = {
      format_version: "1.2",
      resource_changes: details,
      ...(firewalls !== undefined
        ? { output_changes: { wanted_firewalls: { actions: ["update"], before: firewalls } } }
        : {}),
    };
    return effect;
  }

  /** What the state holds of {@link extras}. */
  #extraResources(file = this.stateFile) {
    const forgotten = this.#forgotten(file);
    return this.extras
      .flatMap((extra) =>
        RESOURCES[extra.provider]
          .filter((resource) => !isShared(extra.provider, resource))
          .map((resource) => ({
            address: `module.server_${extra.name}.${resource.join(".")}`,
            resource,
            extra,
          })),
      )
      .filter(({ address }) => !forgotten.has(address));
  }

  #forgotten(file = this.stateFile): ReadonlySet<string> {
    if (file === undefined) return this.#out;
    const held = JSON.parse(readFileSync(file, "utf8")) as { forgotten?: string[] };
    return new Set(held.forgotten);
  }

  /** Writes the state: every change gives it a new serial, so a plan saved before is stale. */
  #write(forgotten: ReadonlySet<string>): void {
    this.state.serial++;
    if (this.stateFile === undefined) {
      this.#out = forgotten;
      return;
    }
    const state = { version: 4, serial: this.state.serial, forgotten: [...forgotten] };
    writeFileSync(this.stateFile, `${JSON.stringify(state)}\n`);
  }

  /** What the state still lacks once module `m` was made or deleted. */
  #without(m: ModuleName): Set<string> {
    return new Set([...this.#forgotten()].filter((each) => !each.startsWith(`module.${m}.`)));
  }

  /** Makes `provider`'s server at module `m`, as an apply does, also one that stops afterwards. */
  create(m: ModuleName, provider: CloudProvider): void {
    this.#write(this.#without(m));
    // Where a server's id is its name, the new one answers to the lost one's.
    this.gone.delete(NEW_SERVERS[provider].id);
    this.state.servers[m] = {
      ...NEW_SERVERS[provider],
      provider,
      protected: deleteProtected(provider),
    };
  }

  /** A refresh-only plan: what of the state its provider doesn't find. It changes nothing. */
  async #look(dir: string, planFile: string): Promise<PlanSummary> {
    if (this.failLook !== undefined) throw this.failLook;
    const config = await readConfig(dir);
    requireClearMoves(config);
    for (const [m, p] of config.modules) {
      if (!this.#installed.has(`${m}:${p}`)) {
        throw new Error(`Module not installed: module.${m} (run init)`);
      }
    }
    const drift = (Object.entries(this.state.servers) as [ModuleName, FakeServer][]).flatMap(
      ([m, server]) =>
        this.#ownResources(m, server.provider).flatMap((resource) => {
          const { address, type, name, provider } = change(m, server.provider, resource, "delete");
          const itself = type === SERVER_TYPE[server.provider] && this.gone.has(server.id);
          // `terraform_data` is in the state alone.
          const unseen = this.unseen && type !== "terraform_data";
          return (unseen || itself) && !this.#forgotten().has(address)
            ? [{ address, type, name, provider, action: "delete" as const, attributes: [] }]
            : [];
        }),
    );
    for (const { address, resource, extra } of this.#extraResources()) {
      const unseen = this.unseen && resource[0] !== "terraform_data";
      if (!unseen && !(extra.gone && isServer(extra.provider, resource))) continue;
      const { type, name, provider } = change("server", extra.provider, resource, "delete");
      drift.push({ address, type, name, provider, action: "delete" as const, attributes: [] });
    }
    for (const { address, resource, provider: id } of this.#rootResources()) {
      if (!this.unseen || resource[0] === "terraform_data") continue;
      const { type, name, provider } = change("server", id, resource, "delete");
      drift.push({ address, type, name, provider, action: "delete" as const, attributes: [] });
    }
    const content = `fake look ${++this.#counter} at ${dir}`;
    await writeFile(planFile, content);
    return {
      engine: this.info,
      dir,
      planFile,
      planHash: sha256(content),
      createdAt: "2026-10-13T12:00:00.000Z",
      changes: [],
      counts: { create: 0, update: 0, delete: 0, replace: 0 },
      hasDestroy: false,
      planJson: {},
      ...(drift.length > 0 ? { drift } : {}),
    };
  }

  #isGone(server: FakeServer): boolean {
    return this.#refreshed && this.gone.has(server.id);
  }

  /** True when the provider deleted `server`, or the state forgot it: the plan makes it anew. */
  #serverMissing(m: ModuleName, server: FakeServer): boolean {
    const [type, name] = SERVER_SPEC[server.provider];
    return this.#isGone(server) || this.#forgotten().has(`module.${m}.${type}.${name}`);
  }

  #stray(m: ModuleName, provider: CloudProvider, resource: readonly [string, string]): boolean {
    return (
      m === "server" &&
      this.strays.some((each) => each.provider === provider && each.resource[0] === resource[0])
    );
  }

  /** The deletes of what the state holds of `server` at module `m` and its provider still has. */
  #deleted(
    m: ModuleName,
    server: FakeServer,
    effect: Effect,
    details: Record<string, unknown>[],
  ): void {
    for (const resource of this.#ownResources(m, server.provider)) {
      const c = change(m, server.provider, resource, "delete");
      const itself = resource[0] === SERVER_TYPE[server.provider];
      if (this.#forgotten().has(c.address) || (itself && this.#isGone(server))) continue;
      effect.clears = true;
      effect.changes.push(c);
      const id = itself ? server.id : `${resource[1]}-${server.id}`;
      details.push({
        address: c.address,
        type: c.type,
        change: { actions: ["delete"], before: { id, name: APP }, after: null },
      });
    }
  }

  async plan(
    dir: string,
    planFile: string,
    options: IacRunOptions & { destroy?: boolean; refreshOnly?: boolean } = {},
  ): Promise<PlanSummary> {
    if (options.destroy) throw new Error("a move never plans a whole-root destroy");
    if (options.refreshOnly === true) return this.#look(dir, planFile);
    const config = await readConfig(dir);
    requireClearMoves(config);
    this.#refreshed = options.env?.TF_CLI_ARGS_plan !== "-refresh=false";
    const effect = this.#compute(config, options.vars ?? {}, options.env);
    this.tamper?.(effect);
    const failure = this.failPlan?.(effect);
    if (failure) throw failure;
    if (this.planJsonFor) effect.planJson = this.planJsonFor(effect);
    const content = `fake plan ${++this.#counter} for ${dir}`;
    await writeFile(planFile, content);
    const planHash = sha256(content);
    this.#effects.set(planHash, effect);
    this.plans.push({ hash: planHash, effect });
    this.events.push({ type: "plan", hash: planHash, vars: JSON.stringify(options.vars ?? {}) });
    const count = (action: string) => effect.changes.filter((c) => c.action === action).length;
    return {
      engine: this.info,
      dir,
      planFile,
      planHash,
      createdAt: "2026-10-13T12:00:00.000Z",
      changes: effect.changes,
      counts: {
        create: count("create"),
        update: count("update"),
        delete: count("delete"),
        replace: count("replace"),
      },
      hasDestroy: effect.destroys.length > 0 || effect.clears === true,
      planJson: effect.planJson,
      ...(effect.moved.length > 0 ? { moves: effect.moved } : {}),
    };
  }

  async apply(dir: string, planFile: string, approval: IacApproval): Promise<IacApplyResult> {
    const hash = sha256(await readFile(planFile));
    if (hash !== approval.approvedPlanHash) throw new Error("plan hash mismatch");
    const effect = this.#effects.get(hash);
    if (!effect) throw new Error("unknown plan");
    if ((effect.destroys.length > 0 || effect.clears === true) && approval.allowDestroy !== true) {
      throw new Error("the plan deletes resources but the approval does not allow it");
    }
    this.applied.push(hash);
    this.events.push({
      type: "apply",
      hash,
      deletes: effect.changes.filter((c) => c.action === "delete").map((c) => c.address),
      creates: effect.changes.filter((c) => c.action === "create").map((c) => c.address),
      updates: effect.changes.filter((c) => c.action === "update").map((c) => c.address),
      moves: effect.moved.length,
    });
    if (effect.serial !== this.state.serial) {
      return { ok: false, outputs: {}, log: "Error: Saved plan is stale" };
    }
    if (effect.twice !== undefined) {
      const log = `Error: SSH key is already in use, with ${effect.twice}`;
      return { ok: false, outputs: {}, log };
    }
    const failure = this.failApply?.(effect);
    if (failure) return { ok: false, outputs: {}, log: failure };
    for (const m of effect.destroys) {
      const server = this.state.servers[m];
      // One that is gone, or out of the state, is not deleted by the plan.
      if (server?.protected && !this.#serverMissing(m, server)) {
        return { ok: false, outputs: {}, log: `Error: server deletion is protected (module.${m})` };
      }
    }
    for (const [from, to] of effect.moves) {
      this.state.servers[to] = this.state.servers[from];
      delete this.state.servers[from];
    }
    for (const m of effect.unprotects) {
      const server = this.state.servers[m];
      if (server) server.protected = false;
    }
    for (const m of effect.destroys) {
      delete this.state.servers[m];
      this.#write(this.#without(m));
    }
    for (const [m, provider] of effect.creates) this.create(m, provider);
    this.strays = [];
    this.extras = [];
    for (const provider of effect.unshares) this.#rooted.delete(provider);
    if (effect.dnsTo !== undefined) this.state.dns = effect.dnsTo;
    if (effect.edgeTo !== undefined) this.state.edge = effect.edgeTo;
    this.#write(this.#forgotten());
    const config = await readConfig(dir);
    this.state.outputs = outputsOf(
      config,
      this.state.servers,
      config.dns !== undefined || config.edge !== undefined,
    );
    return { ok: true, outputs: structuredClone(this.state.outputs), log: "Apply complete!" };
  }

  /** The outputs the last successful apply recorded (a plan without changes does not update them). */
  async output(_dir: string): Promise<Record<string, unknown>> {
    return structuredClone(this.state.outputs);
  }

  /** Takes `addresses` out of the state, which gets a new serial: a plan saved before is stale. */
  async stateRemove(_dir: string, addresses: readonly string[]): Promise<void> {
    this.#write(new Set([...this.#forgotten(), ...addresses]));
    this.events.push({ type: "state-rm", addresses: [...addresses] });
  }

  /**
   * The addresses the state in `file` holds of the servers' modules and of the root's shared keys, a
   * server its provider deleted too.
   */
  serverResources(file = this.stateFile): string[] {
    const forgotten = this.#forgotten(file);
    const held = (Object.entries(this.state.servers) as [ModuleName, FakeServer][]).flatMap(
      ([m, { provider }]) =>
        this.#ownResources(m, provider).map(([type, name]) => `module.${m}.${type}.${name}`),
    );
    const strays = this.strays.map(({ resource: [type, name] }) => `module.server.${type}.${name}`);
    const extras = this.#extraResources(file).map(({ address }) => address);
    const root = this.#rootResources(file).map(({ address }) => address);
    return [...held, ...strays, ...extras, ...root].filter((address) => !forgotten.has(address));
  }

  readonly providerSchemas = noProviderSchemas;
  /** `state list`: of the servers' state what the fake holds, of the bucket's what its file says. */
  readonly stateResources = async (file: string): Promise<string[]> =>
    basename(file) === "storage.tfstate"
      ? plainStateResources(file)
      : this.serverResources(this.stateFile === undefined ? undefined : file);
  async untaint(): Promise<void> {}
  async importResource(): Promise<void> {}
}

/**
 * The root outputs of the rendered configuration over the servers in the state: `server_*` and
 * `url` follow the live module, `servers` lists every server module's server by provider, and
 * `wanted_firewalls` the firewall of each whose provider's connector applies it.
 */
function outputsOf(
  config: Pick<FakeConfig, "modules" | "live" | "variables">,
  servers: Partial<Record<ModuleName, FakeServer>>,
  dns: boolean,
): Record<string, unknown> {
  const live = config.live ? servers[config.live] : undefined;
  const byProvider: Record<string, { ipv4: string; ipv6: string; id: string }> = {};
  const firewalls: Record<string, unknown> = {};
  for (const [m, provider] of config.modules) {
    const server = servers[m];
    if (server) byProvider[provider] = { ipv4: server.ipv4, ipv6: server.ipv6, id: server.id };
    if (server && cloudProvider(provider).terraform.connectorFirewall) {
      firewalls[m] = fakeWantedFirewall(provider, server.id);
    }
  }
  return {
    ...(live
      ? {
          server_ipv4: live.ipv4,
          server_ipv6: live.ipv6,
          server_id: live.id,
          server_name: APP,
          url: dns ? `https://${DOMAIN}` : `http://${live.ipv4}`,
        }
      : {}),
    servers: byProvider,
    ...(dns ? { fastly_service_id: "svc-1", fastly_backend_name: "opscrew_origin" } : {}),
    ...(Object.keys(firewalls).length > 0 ? { wanted_firewalls: firewalls } : {}),
  };
}

export interface FakeHost {
  app: boolean;
  /** The edge's proxy (Caddy, nginx or OpenLiteSpeed) runs. */
  caddy: boolean;
  /** What the database holds (a marker, never real data). */
  db: string;
  dump?: string;
  /**
   * A move's marker in the app's folder (FR-3027): `waiting`, the deploys bring up only the
   * services; `copied`, they deploy the app and skip the check from outside.
   */
  marker?: "waiting" | "copied";
  /** The app's workers and cron run ({@link FakeHosts.processes}). */
  beside?: boolean;
  /** A move from a cloud keeps them stopped: a deploy only makes their containers. */
  besideHeld?: boolean;
  /** `opscrew maintenance on` closed the app there (feature 107). */
  closed?: boolean;
  /** The image the last deploy wrote to `.env`. */
  image?: string;
  /** What the last deploy's start script recorded (`.start.outcome`). */
  outcome?: string;
  /** The server has its publicly trusted certificate through the domain's DNS (#607). */
  certificate?: boolean;
  /** What named themselves in the requests that the app's own proxy logged. */
  seen?: string[];
}

/** What a server that renews its certificate through Bunny DNS says of it. */
const RENEWING = `look=app-tls
Environment=OPSCREW_DOMAIN=${DOMAIN}
Environment=OPSCREW_DOMAIN_WWW=no
Environment=OPSCREW_ACME_HOOK=/usr/local/sbin/opscrew-acme-dns01-bunny
timer=yes
files=yes
certificate=yes
`;

/** The image the deploy workflow's build of the branch pushes. */
export const BUILT_IMAGE = `ghcr.io/acme/shop@sha256:${"e".repeat(64)}`;

/** The plain operation a server command performs, for the event trail. */
function opOf(command: string): string {
  // A third-party edge's move (#607): the proxy's own check, and the app's proxy's log.
  if (command.includes("look=app-tls")) return "certificate?";
  if (/^curl .* --resolve /.test(command)) {
    return command.includes("-H @-") ? "origin with the header?" : "origin?";
  }
  if (command.includes("docker compose logs ") && command.includes(" app-proxy")) return "seen?";
  if (command.includes("opscrew-ready")) return "ready?";
  if (command.endsWith("docker compose stop app")) return "stop app";
  if (/docker compose up -d(?: --no-deps)? app$/.test(command)) return "start app";
  // The edge's proxy: Caddy, nginx or OpenLiteSpeed.
  const edge = /docker compose (stop|up -d) (caddy|nginx|openlitespeed)$/.exec(command);
  if (edge) return `${edge[1] === "stop" ? "stop" : "start"} ${edge[2]}`;
  if (/docker compose exec -T (caddy|nginx|openlitespeed) /.test(command)) return "reload edge";
  // The app's stateful services, which a move's window stops (with time to stop cleanly) and starts.
  // The services start waiting until they run; the workers and cron start with the app.
  const services =
    /docker compose (stop(?: -t \d+)?|up -d(?: --wait| --no-deps)?) ([a-z0-9 -]+)$/.exec(command);
  if (services) return `${services[1]?.startsWith("up") ? "start" : "stop"} ${services[2]}`;
  // The app's web container by its name on its isolated `<app>_internal` network.
  if (
    /--entrypoint wget (caddy|nginx|openlitespeed) /.test(command) ||
    new RegExp(`--network ${APP}_internal --entrypoint wget `).test(command)
  ) {
    const byName = `--filter label=com.docker.compose.project=${APP} --filter label=com.docker.compose.service=app `;
    return command.includes(byName) ? "health" : "health by the app alias";
  }
  if (command.includes("pg_database_size")) return "db size";
  if (command.includes("pg_dump")) return "dump";
  if (command.includes("pg_restore --list")) return "verify dump";
  // The load of a database with two logins (047): the app's objects restored as app_owner.
  if (/pg_restore -h \S+ -U app_owner /.test(command)) return "load";
  if (command.includes("pg_restore")) return "restore";
  if (command.includes("DROP DATABASE")) return "empty db";
  if (command.startsWith(`rm -f /srv/apps/${APP}/opscrew-move.dump`)) return "rm dump";
  // The release command in the window, in a one-off run of the deployed compose file's service.
  if (command.endsWith("config --services")) return "services?";
  if (command.includes("docker compose run --rm --no-deps -T release")) return "release";
  // A move's marker (FR-3027), what the last deploy left, and the services it started.
  if (command.endsWith(`: > /srv/apps/${APP}/.move.waiting`)) return "mark waiting";
  if (command.endsWith(`copied > /srv/apps/${APP}/.move.waiting`)) return "mark copied";
  if (command === `rm -f /srv/apps/${APP}/.move.waiting`) return "remove marker";
  if (command.endsWith(`: > /srv/apps/${APP}/.move.beside`)) return "hold beside";
  if (command === `rm -f /srv/apps/${APP}/.move.beside`) return "release beside";
  if (command.includes("printf 'image=%s")) return "deployed?";
  if (command.endsWith(`cat ${MOVE_WAITING} 2> /dev/null || echo none`)) return "marker?";
  if (command.includes(CLOSED_READ_PRESENT)) return "closed?";
  if (command.includes("docker compose ps --status running --services")) return "services up?";
  return command;
}

/** Where the app's services keep their data on a server OpsCrew deploys to over SSH. */
const DATA_ROOT = `/srv/data/${APP}`;

/**
 * What the move asked of a carrier's path list (`/opscrew-paths`, put into it before it starts):
 * the paths a read stages (`readPaths`, with the root and every folder above them) or an update
 * removes first (`updateVolume`), on the server `host`.
 */
export interface DeltaCall {
  host: string;
  op: "readPaths" | "updateVolume";
  paths: string[];
}

/**
 * The two servers' shells (Compose services, the database marker) and their Docker APIs, which a
 * move reaches over `ssh … docker system dial-stdio` ({@link FakeHosts.streams}): the app's
 * containers, its services' data folders, the carrier and the one-off postgres containers that
 * dump the database into the move's dump volume and restore it.
 */
export class FakeHosts {
  readonly hosts = new Map<string, FakeHost>();
  /** Each server's Docker, by address. */
  readonly dockers = new Map<string, FakeDocker>();
  /** Makes an operation fail (a result) or the connection break (an error). */
  fail: ((host: string, op: string) => CommandResult | Error | undefined) | undefined;
  /** The stateful services on the app's server, each with a data folder (`db`: Postgres). */
  services: string[] = ["db"];
  /** The app's workers and cron, by their services' names. */
  processes: string[] = [];
  /**
   * What the compose file last deployed on a server has the app depend on, by address: Compose
   * starts these with the app too, unless it is told `--no-deps`.
   */
  readonly needs = new Map<string, string[]>();
  /** Services Docker kills when they are stopped (exit 137), by `<host> <service>`. */
  readonly killed = new Set<string>();
  dbSize = 52_428_800;
  readonly #dialers = new Map<string, ReturnType<typeof fakeDialStdio>>();

  readonly #broken = new Map<string, string>();

  /**
   * From now on ssh cannot reach `host`'s Docker: each connection closes at once, ssh saying
   * `stderr` (which may name the server), as a lost link does; open connections end.
   */
  breakDocker(host: string, stderr: string): void {
    this.#broken.set(host, stderr);
    this.#dialers.get(host)?.close();
    this.#dialers.delete(host);
  }

  /** Undoes {@link breakDocker}. */
  mendDocker(host: string): void {
    this.#broken.delete(host);
  }

  /** `ssh … deploy@<host> … docker system dial-stdio`: a byte pipe to that server's Docker. */
  readonly streams: StreamRunner = {
    open: (command, args, options) => {
      const login = args.find((arg) => arg.startsWith("deploy@")) ?? "";
      const host = login.slice("deploy@".length);
      const broken = this.#broken.get(host);
      if (broken !== undefined) {
        const [local, remote] = duplexPair();
        const kill = () => {
          local.destroy();
          remote.destroy();
        };
        setImmediate(kill);
        return { stream: local, exit: Promise.resolve({ exitCode: 255, stderr: broken }), kill };
      }
      let dialer = this.#dialers.get(host);
      if (dialer === undefined) {
        dialer = fakeDialStdio(this.docker(host));
        this.#dialers.set(host, dialer);
      }
      return dialer.open(command, args, options);
    },
  };

  /** The Docker API of the server at `ip`, with the carrier's and postgres's images. */
  docker(ip: string): FakeDocker {
    let docker = this.dockers.get(ip);
    if (docker === undefined) {
      docker = new FakeDocker();
      docker.images.add(IMAGES.busybox.ref);
      docker.images.add(IMAGES.postgres.ref);
      docker.onStart = (container) => this.#oneOff(ip, container);
      docker.addFolder("/srv/data");
      docker.addFolder(DATA_ROOT);
      this.dockers.set(ip, docker);
    }
    return docker;
  }

  /**
   * The app's containers on `ip` as its deploy leaves them: `app`, and each stateful service with
   * its data (`data` its files) at the same path in the container: on a server a folder bound
   * from `/srv/data/<app>/<service>`, in the user's Portainer (`stack`) the stack's named volume
   * `opscrew-<app>_<service>_data`.
   */
  seed(ip: string, data: Record<string, FakeFile> = {}, stack = false): void {
    const docker = this.docker(ip);
    const project = stack ? `opscrew-${APP}` : APP;
    const container = (service: string, source?: string) => {
      const id = `${ip}-${service}`.replace(/[^a-z0-9]/gi, "0").padEnd(64, "0");
      if (docker.containers.has(id)) return;
      if (source !== undefined && !stack && !docker.folders.has(source)) {
        docker.addFolder(source, data);
      }
      if (source !== undefined && stack && !docker.volumes.has(source)) {
        docker.addVolume(source, data, { [COMPOSE_PROJECT_LABEL]: project });
      }
      docker.containers.set(id, {
        id,
        name: `${project}-${service}-1`,
        image:
          service === "app" ? `ghcr.io/acme/shop@sha256:${"c".repeat(64)}` : IMAGES.postgres.ref,
        cmd: [],
        env: [],
        labels: { [COMPOSE_PROJECT_LABEL]: project, [COMPOSE_SERVICE_LABEL]: service },
        binds: [],
        mounts:
          source === undefined
            ? []
            : [
                {
                  type: stack ? "volume" : "bind",
                  source,
                  target: "/var/lib/postgresql/data",
                },
              ],
        state: "running",
        exitCode: 0,
        stdout: "",
        stderr: "",
      });
    };
    container("app");
    for (const service of this.services) {
      container(service, stack ? `${project}_${service}_data` : `${DATA_ROOT}/${service}`);
    }
  }

  /** Sets the state of the containers of `services` on `ip` (Compose's stop or start). */
  #starts = 0;

  #compose(ip: string, verb: "stop" | "start", services: readonly string[]): void {
    for (const container of this.docker(ip).containers.values()) {
      const service = container.labels[COMPOSE_SERVICE_LABEL] ?? "";
      if (container.labels[COMPOSE_PROJECT_LABEL] !== APP || !services.includes(service)) continue;
      if (verb === "start" && container.state !== "running") {
        // Docker's own clock: each start is later than the one before.
        container.startedAt = new Date(Date.UTC(2026, 9, 3) + ++this.#starts * 1000).toISOString();
      }
      container.state = verb === "stop" ? "exited" : "running";
      container.exitCode = verb === "stop" && this.killed.has(`${ip} ${service}`) ? 137 : 0;
    }
  }

  /** The dump in the dump volume a one-off container mounts at `/dump`. */
  #dumpFile(ip: string, container: FakeContainer): FakeFile | undefined {
    const mount = container.mounts.find((m) => m.target === "/dump");
    return mount === undefined
      ? undefined
      : this.docker(ip).volumes.get(mount.source)?.files.get("app.dump");
  }

  /**
   * A one-off postgres container's command, as `pg_dump`, `pg_restore --list`, `psql` and
   * `pg_restore` would run it against the server's database marker; the carrier's built-ins
   * answer every other command.
   */
  #oneOff(ip: string, container: FakeContainer): FakeRun | undefined {
    const listed = container.files?.get("opscrew-paths")?.data?.toString("utf8");
    if (listed !== undefined) {
      // A stage mounts its source at /source; an update removes from what it mounts at /data.
      const stages = container.mounts.some((mount) => mount.target === "/source");
      const paths = listed.split(/\n/).filter((line) => line !== "");
      this.deltas.push({ host: ip, op: stages ? "readPaths" : "updateVolume", paths });
    }
    const mysql = this.#mysqlOneOff(ip, container);
    if (mysql !== undefined) return mysql;
    const [program, ...args] = container.cmd;
    const script = program === "sh" ? (args[1] ?? "") : "";
    const op = script.includes("pg_dump")
      ? "dump"
      : /pg_restore -h \S+ -U app_owner /.test(script)
        ? "load"
        : script.includes("pg_restore --list")
          ? "verify dump"
          : program === "psql"
            ? "empty db"
            : program === "pg_restore"
              ? "restore"
              : undefined;
    if (op === undefined) return undefined;
    this.events.push({ type: "remote", host: ip, op });
    const failure = this.fail?.(ip, op);
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    const h = this.host(ip);
    const file = this.#dumpFile(ip, container);
    const failed = (stderr: string): FakeRun => ({ exitCode: 1, stderr });
    switch (op) {
      case "dump": {
        const mount = container.mounts.find((m) => m.target === "/dump");
        const volume = this.docker(ip).volumes.get(mount?.source ?? "");
        volume?.files.set("app.dump", {
          type: "file",
          mode: 0o600,
          uid: 0,
          gid: 0,
          data: Buffer.from(h.db),
        });
        return { exitCode: 0 };
      }
      case "verify dump":
        if (file?.data === undefined) return failed("pg_restore: error: could not open input file");
        return {
          exitCode: 0,
          stdout: `${createHash("sha256").update(file.data).digest("hex")}  /dump/app.dump\n`,
        };
      case "empty db":
        h.db = "empty";
        return { exitCode: 0 };
      case "load":
        if (file?.data === undefined) return failed("pg_restore: error: could not open input file");
        // `DROP DATABASE … WITH (FORCE)` first: what the database held goes.
        h.db = file.data.toString("utf8");
        return { exitCode: 0 };
      default:
        if (h.app)
          return failed('pg_restore: error: database "app" is being accessed by other users');
        if (file?.data === undefined) return failed("pg_restore: error: could not open input file");
        // Without `--clean`, a restore onto a database that holds tables fails.
        if (h.db !== "empty") {
          return failed(
            'pg_restore: error: could not execute query: ERROR:  relation "orders" already exists',
          );
        }
        h.db = file.data.toString("utf8");
        return { exitCode: 0 };
    }
  }

  /** A MySQL or MariaDB service's data on `ip`: its folder on a server, its volume in Portainer. */
  #serviceData(ip: string, service: string) {
    const docker = this.docker(ip);
    return (
      docker.folders.get(`${DATA_ROOT}/${service}`) ??
      docker.volumes.get(`opscrew-${APP}_${service}_data`)
    );
  }

  /**
   * A one-off MySQL or MariaDB client's command (its service the script's `$1`): the dump writes
   * the service's files into the move volume as text ending in `-- Dump completed`, the check
   * gives its SHA-256, the ping answers, and the restore puts the dump's files into the service's
   * data, each rewritten as a restore does (`(restored)` added), the rest left as it was. Root's
   * login file must be there.
   */
  #mysqlOneOff(ip: string, container: FakeContainer): FakeRun | undefined {
    const [, , script = "", , service = ""] = container.cmd;
    if (container.image !== IMAGES.mysql.ref && container.image !== IMAGES.mariadb.ref) {
      return undefined;
    }
    const op = /mysqldump|mariadb-dump/.test(script)
      ? `dump ${service}`
      : script.includes("Dump completed")
        ? `verify ${service} dump`
        : /mysqladmin|mariadb-admin/.test(script)
          ? `${service} ready?`
          : `restore ${service}`;
    this.events.push({ type: "remote", host: ip, op });
    const failure = this.fail?.(ip, op);
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    if (container.files?.get("tmp/opscrew.my.cnf") === undefined) {
      return { exitCode: 1, stderr: "Access denied for user 'root'" };
    }
    const mount = container.mounts.find((m) => m.target === "/dump");
    const volume = this.docker(ip).volumes.get(mount?.source ?? "");
    const data = this.#serviceData(ip, service);
    const dump = volume?.files.get("all.sql")?.data;
    if (op === `dump ${service}`) {
      const entries = [...(data?.files ?? [])].map(([path, file]) => [
        path,
        { ...file, data: file.data?.toString("base64") },
      ]);
      const text = `${JSON.stringify(entries)}\n-- Dump completed\n`;
      volume?.files.set("all.sql", {
        type: "file",
        mode: 0o600,
        uid: 0,
        gid: 0,
        data: Buffer.from(text),
      });
      return { exitCode: 0 };
    }
    if (op === `verify ${service} dump`) {
      if (dump === undefined || !dump.toString("utf8").trimEnd().endsWith("-- Dump completed")) {
        return { exitCode: 1 };
      }
      return {
        exitCode: 0,
        stdout: `${createHash("sha256").update(dump).digest("hex")}  /dump/all.sql\n`,
      };
    }
    if (op === `${service} ready?`) return { exitCode: 0 };
    if (dump === undefined || data === undefined) return { exitCode: 1 };
    const entries = JSON.parse(dump.toString("utf8").split("\n")[0] ?? "[]") as [
      string,
      FakeFile & { data?: string },
    ][];
    // As a dump's statements do, it replaces what it holds, and leaves the rest as it was.
    for (const [path, file] of entries) {
      const bytes = file.data === undefined ? undefined : Buffer.from(file.data, "base64");
      data.files.set(path, {
        ...file,
        ...(bytes === undefined
          ? {}
          : { data: Buffer.concat([bytes, Buffer.from(" (restored)")]) }),
      } as FakeFile);
    }
    return { exitCode: 0 };
  }
  /**
   * The deployed compose file has a `release` service (the plan has `app.releaseCommand`): each
   * full deploy migrates the database, an empty one to the schema of HEAD.
   */
  release = false;

  /** The release command fails on an empty database (the framework's `migrate` needs its tables). */
  releaseNeedsData = false;

  /**
   * Whether the release command finds the data it needs on `ip`: by default, the database marker
   * holds something.
   */
  hasData: (ip: string) => boolean = (ip) => this.host(ip).db !== "empty";

  /** What a third-party edge's origin asks of each request: its secret header, or its certificate. */
  edgeProof: { header?: string; mtls?: true; selfSigned?: true; noTls?: true } | undefined;

  /** What the move asked of the carriers' path lists, in order ({@link DeltaCall}). */
  readonly deltas: DeltaCall[] = [];

  constructor(readonly events: MoveEvent[]) {}

  host(ip: string): FakeHost {
    let host = this.hosts.get(ip);
    if (!host) {
      host = { app: false, caddy: false, db: "empty" };
      this.hosts.set(ip, host);
    }
    return host;
  }

  readonly remote = (ip: string): RemoteExec => ({
    host: ip,
    run: (command, options) => this.run(ip, command, options?.input),
  });

  /** How `ip`'s proxy answers a request to itself, as curl says it: its status, then its exit code. */
  #ownAnswer(ip: string, command: string, input: string | undefined): string {
    const h = this.host(ip);
    if (!h.caddy) return "000 7\n";
    const proof = this.edgeProof;
    if (proof?.noTls === true) return "000 35\n";
    if (proof?.mtls === true) return "000 56\n";
    const trusts = command.includes(" -k ");
    if (!trusts && proof?.selfSigned !== true && h.certificate === false) return "000 60\n";
    if (!trusts && proof?.selfSigned === true) return "000 60\n";
    if (proof?.header !== undefined && !(input ?? "").includes(proof.header)) return "403 0\n";
    return h.app ? "200 0\n" : "502 0\n";
  }

  async run(ip: string, command: string, input?: string): Promise<CommandResult> {
    // The read before any change, whether a benchmark is at work there: none is.
    if (command.includes("opscrew-host: benchmark-running")) {
      return { exitCode: 0, stdout: "", stderr: "" };
    }
    const op = opOf(command);
    this.events.push({ type: "remote", host: ip, op });
    const failure = this.fail?.(ip, op);
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    const h = this.host(ip);
    const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
    switch (op) {
      case "ready?":
        return ok("ready\n");
      case "origin?":
      case "origin with the header?":
        return ok(this.#ownAnswer(ip, command, input));
      case "seen?":
        return ok(`${(h.seen ?? []).filter((name) => command.includes(name)).length}\n`);
      case "certificate?":
        return ok(h.certificate === true ? RENEWING : "look=app-tls\n");
      case "stop app":
        h.app = false;
        this.#compose(ip, "stop", ["app"]);
        return ok();
      case "start app":
        if (h.closed === true && command.includes(closedTest())) {
          return { exitCode: 79, stdout: "", stderr: "" };
        }
        if (!command.includes("--no-deps")) {
          this.#compose(ip, "start", this.needs.get(ip) ?? []);
        }
        h.app = true;
        this.#compose(ip, "start", ["app"]);
        return ok();
      case "stop caddy":
      case "stop nginx":
      case "stop openlitespeed":
        h.caddy = false;
        return ok();
      case "start caddy":
      case "start nginx":
      case "start openlitespeed":
        h.caddy = true;
        return ok();
      case "health":
        return h.app ? ok() : { exitCode: 1, stdout: "", stderr: "wget: can't connect" };
      case "health by the app alias":
        return { exitCode: 1, stdout: "", stderr: "wget: bad address 'app'" };
      case "db size":
        return ok(`${this.dbSize}\n`);
      case "dump":
        h.dump = h.db;
        return ok();
      case "restore":
        if (h.app) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: 'pg_restore: error: database "app" is being accessed by other users',
          };
        }
        if (h.dump === undefined) return { exitCode: 1, stdout: "", stderr: "No such file" };
        // Without `--clean`, a restore onto a database that holds tables fails.
        if (h.db !== "empty") {
          return {
            exitCode: 1,
            stdout: "",
            stderr:
              'pg_restore: error: could not execute query: ERROR:  relation "orders" already exists',
          };
        }
        h.db = h.dump;
        return ok();
      case "load":
        if (h.dump === undefined) return { exitCode: 1, stdout: "", stderr: "No such file" };
        // `DROP DATABASE … WITH (FORCE)` first: what the database held goes.
        h.db = h.dump;
        return ok();
      case "verify dump":
        if (h.dump === undefined) return { exitCode: 1, stdout: "", stderr: "No such file" };
        return ok(
          `${createHash("sha256").update(h.dump).digest("hex")}  /srv/apps/${APP}/opscrew-move.dump\n`,
        );
      case "empty db":
        h.db = "empty";
        return ok();
      case "rm dump":
        h.dump = undefined;
        return ok();
      case "services?":
        return ok(this.release ? "app\nrelease\ndb\ncaddy\n" : "app\ndb\ncaddy\n");
      case "release":
        if (!this.release) return { exitCode: 1, stdout: "", stderr: "no such service: release" };
        if (this.releaseNeedsData && !this.hasData(ip)) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: "SQLSTATE[42S02]: Base table or view not found",
          };
        }
        h.db = `${h.db} (migrated)`;
        return ok();
      case "mark waiting":
        h.marker = "waiting";
        return ok();
      case "mark copied":
        h.marker = "copied";
        return ok();
      case "remove marker":
        h.marker = undefined;
        return ok();
      case "hold beside":
      case "release beside":
        h.besideHeld = op === "hold beside";
        return ok();
      case "marker?":
        return ok(h.marker === undefined ? "none\n" : h.marker === "copied" ? "copied\n" : "");
      case "closed?":
        return ok(h.closed === true ? `\n${CLOSED_READ_PAGE}\n` : "");
      case "deployed?":
        return ok(
          `image=${h.image ?? ""}\nmarker=${h.marker === undefined ? "none" : h.marker === "copied" ? "copied" : ""}\n`,
        );
      case "services up?":
        return ok(
          [...this.docker(ip).containers.values()]
            .filter((c) => c.labels[COMPOSE_PROJECT_LABEL] === APP && c.state === "running")
            .map(
              (c) =>
                `${c.labels[COMPOSE_SERVICE_LABEL]}${command.includes("{{.Image}}") ? `|${c.image}` : ""}\n`,
            )
            .join(""),
        );
      default: {
        const services = /^(stop|start) ([a-z0-9 -]+)$/.exec(op);
        if (services) {
          const names = services[2]?.split(" ") ?? [];
          this.#compose(ip, services[1] as "stop" | "start", names);
          if (names.some((name) => this.processes.includes(name)))
            h.beside = services[1] === "start";
        }
        return ok();
      }
    }
  }

  /** `scp -3 … deploy@A:/path deploy@B:/path`: copies the dump marker. */
  scp(args: readonly string[]): CommandResult {
    const at = (arg: string) => /^deploy@\[?([^\]]+?)\]?:/.exec(arg)?.[1] ?? "";
    const from = at(args[args.length - 2] ?? "");
    const to = at(args[args.length - 1] ?? "");
    this.events.push({ type: "scp", from, to });
    const failure = this.fail?.(from, "scp");
    if (failure instanceof Error) throw failure;
    if (failure) return failure;
    const source = this.host(from);
    if (source.dump === undefined) return { exitCode: 1, stdout: "", stderr: "scp: No such file" };
    this.host(to).dump = source.dump;
    return { exitCode: 0, stdout: "", stderr: "" };
  }

  /**
   * What the deploy workflow's start step does on `ip` with `image`: the edge, then while a move's
   * marker holds the app only the services, with the app's container created but never started
   * (`held`, FR-3027); otherwise the release command, when there is one, migrates the database (an
   * empty one to the schema of HEAD, unless it needs data: then it fails and nothing starts), and
   * the app runs: `moved` when the marker says `copied`, which skips the check from outside.
   */
  deploy(ip: string, image = BUILT_IMAGE): FakeDeployOutcome {
    const h = this.host(ip);
    h.caddy = true;
    const app = (state: "created" | "running") => {
      for (const container of this.docker(ip).containers.values()) {
        if (container.labels[COMPOSE_SERVICE_LABEL] === "app") container.state = state;
      }
    };
    if (h.marker === "waiting") {
      this.seed(ip);
      if (!h.app) app("created");
      Object.assign(h, { image, outcome: `waiting ${image}` });
      return "held";
    }
    if (this.release) {
      if (this.releaseNeedsData && !this.hasData(ip)) {
        h.outcome = "started";
        return "failed";
      }
      h.db = h.db === "empty" ? "schema of HEAD" : `${h.db} (migrated)`;
    }
    Object.assign(h, { app: true, image, outcome: "finished" });
    if (this.processes.length > 0 && h.besideHeld !== true) h.beside = true;
    this.seed(ip);
    app("running");
    return h.marker === "copied" ? "moved" : "deployed";
  }
}

/** What the start step of {@link FakeHosts.deploy} ended with. */
export type FakeDeployOutcome = "held" | "moved" | "deployed" | "failed";

/**
 * GitHub fake with the deploy workflow: a successful run deploys to `OPSCREW_HOST`, its build of
 * the branch or the image a dispatch's digest names, then checks the app from outside
 * ({@link checkFromOutside}) unless its start step said a move's marker held it or that it started
 * the app on a move's copied data. A failed check fails the run.
 */
export class FakeMoveGitHub extends FakeGitHub implements RetargetGitHubApi {
  conclusion: string | null = "success";
  readonly runs: { workflowFile: string; ref: string; inputs?: Record<string, string> }[] = [];
  /** The workflow's health step: whether the app answers at its public URL, from `host`. */
  checkFromOutside: (host: string) => boolean = () => true;
  /** The runs wait for a required reviewer first (they tell `onWaiting`). */
  reviewer = false;
  /** Set for a promoted environment: what its workflow asks of each run. */
  promoted: PromotedWorkflow | undefined;
  /** With `runner: server`: the server whose runner takes the deploy job, by its label. */
  runsOn: (() => string) | undefined;
  #inputs: Record<string, string> = {};

  constructor(
    readonly events: MoveEvent[],
    readonly hostsFake: FakeHosts,
  ) {
    super();
  }

  override async setActionsSecret(owner: string, repo: string, name: string, value: string) {
    await super.setActionsSecret(owner, repo, name, value);
    this.events.push({ type: "secret", name });
  }

  override async dispatchWorkflow(
    _owner: string,
    _repo: string,
    workflowFile: string,
    ref: string,
    inputs?: Record<string, string>,
    onAccepted?: () => Promise<void>,
  ) {
    this.promoted?.check(ref, inputs);
    const given = inputs !== undefined && Object.keys(inputs).length > 0;
    const digest = inputs?.digest || undefined;
    this.#inputs = { ...inputs };
    this.runs.push({ workflowFile, ref, ...(given ? { inputs } : {}) });
    this.events.push({
      type: "dispatch",
      ref,
      ...(digest !== undefined ? { digest } : {}),
    });
    await onAccepted?.();
    return { runId: 99, url: "https://github.com/acme/shop/actions/runs/99" };
  }

  /** Branches deleted with `deleteBranch`, in order. */
  readonly deletedBranches: string[] = [];

  async deleteBranch(_owner: string, _repo: string, branch: string) {
    this.deletedBranches.push(branch);
    return this.holds.delete(branch) ? ("deleted" as const) : ("absent" as const);
  }

  async waitForWorkflowRun(
    _owner: string,
    _repo: string,
    options: { runId: number; onWaiting?: (htmlUrl: string) => Promise<void> | void },
  ) {
    const htmlUrl = "https://github.com/acme/shop/actions/runs/99";
    if (this.reviewer) await options.onWaiting?.(htmlUrl);
    const host = this.runsOn === undefined ? this.secrets.get("OPSCREW_HOST") : this.runsOn();
    let conclusion = this.conclusion;
    const { digest, tag } = this.#inputs;
    // A promoted environment's workflow checks the image's tag, and skips a paused deploy.
    if (this.promoted !== undefined && this.registry.tags.get(tag ?? "") !== digest) {
      conclusion = "failure";
    }
    if (this.promoted?.skips(this.variables, this.#inputs) === true) {
      return { id: options.runId, conclusion, htmlUrl };
    }
    if (conclusion === "success" && host !== undefined) {
      const image = digest === undefined ? BUILT_IMAGE : `ghcr.io/acme/shop@${digest}`;
      const started = this.hostsFake.deploy(host, image);
      const checked = started === "deployed" ? this.checkFromOutside(host) : started !== "failed";
      if (!checked) conclusion = "failure";
    }
    return { id: options.runId, conclusion, htmlUrl };
  }
}

/** Approval handler that records every decision in the event trail. */
export class RecordingHandler implements ApprovalHandler {
  readonly requests: ApprovalRequest[] = [];
  answer: (request: ApprovalRequest) => boolean | { approved: boolean; confirmation?: string } =
    () => true;

  constructor(readonly events: MoveEvent[]) {}

  async request(request: ApprovalRequest): Promise<ApprovalDecision> {
    this.requests.push(request);
    const raw = this.answer(request);
    const decision = typeof raw === "boolean" ? { approved: raw } : raw;
    const confirmation =
      decision.confirmation ?? (decision.approved ? request.confirmPhrase : undefined);
    this.events.push({
      type: "approval",
      kind: request.kind,
      title: request.title,
      ...(request.planHash !== undefined ? { planHash: request.planHash } : {}),
      ...(request.allowDestroy !== undefined ? { allowDestroy: request.allowDestroy } : {}),
      ...(confirmation !== undefined ? { confirmation } : {}),
      approved: decision.approved,
    });
    return {
      approved: decision.approved,
      approver: "test-user",
      decidedAt: "2026-10-13T12:00:00.000Z",
      ...(confirmation !== undefined ? { confirmation } : {}),
    };
  }
}

/**
 * What a non-interactive CLI run would approve: an infrastructure plan only when `--approve` names
 * its hash (and, for deletions, `--confirm` the app name); the maintenance window only with
 * `--allow-downtime`; a new server's repair only with `--confirm` the app name (its install also
 * with `--approve` its hash); secrets, pushes and pull requests (as `--yes` does).
 */
export interface CliFlags {
  approve?: string;
  allowDowntime?: boolean;
  confirm?: string;
}

export function cliAnswer(flags: () => CliFlags) {
  return (request: ApprovalRequest): boolean | { approved: boolean; confirmation?: string } => {
    const cli = flags();
    if (request.kind === "host-apply") return cli.approve?.toLowerCase() === request.planHash;
    if (request.kind === "iac-apply") {
      const named = cli.approve !== undefined && cli.approve.toLowerCase() === request.planHash;
      if (!named) return false;
      if (request.allowDestroy) {
        return cli.confirm === request.confirmPhrase
          ? { approved: true, confirmation: cli.confirm }
          : false;
      }
      return true;
    }
    if (isMaintenanceWindowRequest(request)) return cli.allowDowntime === true;
    if (isNewServerRepairRequest(request)) {
      const hashed =
        request.planHash === undefined || cli.approve?.toLowerCase() === request.planHash;
      return hashed && cli.confirm === request.confirmPhrase
        ? { approved: true, confirmation: cli.confirm }
        : false;
    }
    return ["github-secrets", "github-settings", "git-push", "pull-request"].includes(request.kind);
  };
}

export interface MoveHarnessOptions {
  from?: CloudProvider;
  /** The new side's provider (default: {@link otherCloud}, DigitalOcean from Hetzner). */
  to?: CloudProvider;
  /** `cloudflare` (default), `other` (a domain without managed DNS) or `none` (no domain). */
  dns?: "cloudflare" | "other" | "none";
  postgres?: boolean;
  interactive?: boolean;
  /** The plan has `app.releaseCommand`, so the deployed compose file has a `release` service. */
  release?: boolean;
  /** Fields the plan has besides: its companions and their folders, say. */
  fields?: Partial<DeployPlan>;
  /** The PostgreSQL `db` has the app's two logins (`logins: separate`, 047). */
  logins?: boolean;
  /** The domain is behind a third-party edge, or its records are at one (#607); before `dns`. */
  edgeDns?: DeployPlan["dns"];
}

/** The cloud provider a move from `provider` goes to by default: the first other one. */
export function otherCloud(provider: CloudProvider): CloudProvider {
  return CloudProviderSchema.options.find((id) => id !== provider) as CloudProvider;
}

/** The live deployment a move starts from (`opscrew/plan.yaml` after provision). */
export function movePlan(options: MoveHarnessOptions = {}): DeployPlan {
  const { edgeDns } = options;
  const dns = edgeDns === undefined ? (options.dns ?? "cloudflare") : "other";
  const postgres = options.postgres ?? true;
  const base = testPlan({
    provider: options.from ?? "hetzner",
    deployed: true,
    postgres,
    ...(dns === "cloudflare" ? { domain: DOMAIN } : {}),
  });
  return DeployPlanSchema.parse({
    ...base,
    // Without the Postgres container nothing derives DATABASE_URL (design leaves it out).
    app: {
      ...base.app,
      env: base.app.env.filter((v) => postgres || v.name !== "DATABASE_URL"),
      ...(options.release === true ? { releaseCommand: "python manage.py migrate --noinput" } : {}),
    },
    ...(dns === "other" ? { dns: { provider: "none", domain: DOMAIN, proxied: false } } : {}),
    ...(edgeDns === undefined
      ? {}
      : {
          dns: edgeDns,
          security: { ...base.security, httpAllowedFrom: edgeDns.proxied ? "edge" : "any" },
        }),
    ...(options.logins === true
      ? {
          services: base.services.map((service) =>
            service.kind === "postgres" ? { ...service, options: { logins: "separate" } } : service,
          ),
        }
      : {}),
    ...options.fields,
    deployment: {
      ...base.deployment,
      ...(dns === "cloudflare" || edgeDns !== undefined ? { url: `https://${DOMAIN}` } : {}),
      ...(edgeDns?.proxied === true
        ? {
            edgeNames: {
              edge: moveEdgeOf(edgeDns)?.id,
              hostnames: [DOMAIN],
              at: "2026-10-11T11:00:00.000Z",
            },
          }
        : {}),
    },
  });
}

/**
 * Leaves in the project at `root` (a git repository holding {@link movePlan}'s plan) what
 * `opscrew provision` left on this computer, and builds every fake a move talks to: the engine,
 * the two servers, GitHub with the deploy workflow, Cloudflare, the outside network and the
 * retarget services. `runEnv` is the run's environment; the returned `env` adds the provider
 * tokens and the user's env file.
 */
export async function moveFakes(
  root: string,
  runEnv: Record<string, string | undefined>,
  options: MoveHarnessOptions = {},
) {
  const from = options.from ?? "hetzner";
  const to = options.to ?? otherCloud(from);
  const edge = moveEdgeOf(options.edgeDns);
  const dns = edge === undefined ? (options.dns ?? "cloudflare") : "other";
  const env: Record<string, string | undefined> = {
    ...runEnv,
    ...TOKENS,
    OPSCREW_APP_ENV_FILE: "production.env",
    ...(edge === undefined
      ? {}
      : {
          BUNNYNET_API_KEY: EDGE_KEY,
          GCORE_PERMANENT_API_TOKEN: EDGE_KEY,
          FASTLY_API_KEY: EDGE_KEY,
          OPSCREW_BUNNY_ACME_KEY: ACME_TOKEN,
        }),
  };
  const paths = resolveProjectPaths(root, { env });
  await writeArchitecture(paths.files.architecture, APP);
  await writeArtifact(
    "requirements",
    paths.files.requirements,
    makeRequirements({
      provider: to,
      dataCriticality: "important",
      budgetMonthly: { amount: 40, currency: "EUR" },
      ...(dns === "none" ? {} : { dnsProvider: dns, domain: DOMAIN }),
    }),
  );
  // What `opscrew provision` left on this computer.
  await ensureDeployKey(paths, new Redactor());
  await ensureStatePassphrase(paths);
  await writeFile(
    generatedValuesFile({ paths }),
    `${JSON.stringify({ env: { SESSION_SECRET: "a".repeat(64) }, dbPassword: "b".repeat(32), ...(edge?.kind === "origin" ? { edgeOriginToken: { current: EDGE_ORIGIN_TOKEN } } : {}) })}\n`,
  );
  await mkdir(paths.files.tfstateDir, { recursive: true });
  await writeFile(join(paths.files.tfstateDir, "prod.tfstate"), '{"version":4}\n');
  await writeFile(paths.files.knownHosts, `${SERVER_IPV4} ${HOST_KEY}\n`);
  await writeFile(
    paths.files.deploySecrets,
    `${JSON.stringify({ host: SERVER_IPV4, repo: "acme/shop", names: ["OPSCREW_APP_ENV"] })}\n`,
  );
  // The look for apps from other repositories on the server a move starts from: none.
  const look = await firstAppLook(paths);
  await writeFile(join(root, "production.env"), `STRIPE_SECRET_KEY=${STRIPE}\n`);

  const events: MoveEvent[] = [];
  /** The snapshot ids the providers' `listSnapshots` answer, by server id (none by default). */
  const snapshotsOf: Record<string, string[]> = {};
  /** The server ids the providers' `listSnapshots` were asked for, in order. */
  const listed: string[] = [];
  const hosts = new FakeHosts(events);
  hosts.release = options.release === true;
  hosts.services = options.postgres === false ? [] : ["db"];
  Object.assign(hosts.host(SERVER_IPV4), { app: true, caddy: true, db: "orders before the move" });
  // The database's files on the old server, as large as the database.
  hosts.seed(SERVER_IPV4, {
    PG_VERSION: { type: "file", mode: 0o600, uid: 999, gid: 999, data: Buffer.alloc(hosts.dbSize) },
  });
  const engine = new FakeMoveEngine(events, { from, dns: dns === "cloudflare", edge });
  /** The third-party edge's API; `forwards`: the origin sees who names itself in a request. */
  const edgeApi = Object.assign(new FakeEdgeApi(SERVER_IPV4), { forwards: true });
  if (edge?.kind === "origin") {
    hosts.edgeProof = {
      header: EDGE_ORIGIN_TOKEN,
      ...(edge.id === "gcore" ? { selfSigned: true } : {}),
    };
  } else if (edge?.kind === "api") hosts.edgeProof = { mtls: true };
  if (edge?.id === "bunny" && edge.kind === "origin") {
    hosts.host(SERVER_IPV4).certificate = true;
    hosts.host(NEW_SERVERS[to].ipv4).certificate = false;
  }
  const certificateHost = new FakeCertificateHost((host) => {
    hosts.host(host).certificate = true;
  });
  /** Where the third-party provider sends visitors now. */
  const edgeLeadsTo = () =>
    edge?.kind === "api" ? edgeApi.address : (engine.edgeServer()?.ipv4 ?? "");
  const github = new FakeMoveGitHub(events, hosts);
  /** Where the domain resolves when DNS is not managed (the user changes it). */
  const manual = { ip: SERVER_IPV4 };
  github.checkFromOutside = (host) => {
    const ip =
      edge !== undefined
        ? edgeLeadsTo()
        : dns === "cloudflare"
          ? engine.dnsServer()?.ipv4
          : dns === "other"
            ? manual.ip
            : host;
    const h = ip === undefined ? undefined : hosts.hosts.get(ip);
    return h?.app === true && h.caddy;
  };
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    events.push({ type: "fetch", url: url.href });
    const ip =
      url.hostname === DOMAIN
        ? edge !== undefined
          ? edgeLeadsTo()
          : dns === "cloudflare"
            ? engine.dnsServer()?.ipv4
            : manual.ip
        : url.hostname.replace(/^\[|\]$/g, "");
    const h = ip !== undefined ? hosts.hosts.get(ip) : undefined;
    const ok = h?.app === true && h.caddy;
    const named = new Headers(init?.headers).get("user-agent");
    if (ok && h !== undefined && named !== null && edgeApi.forwards) {
      h.seen = [...(h.seen ?? []), named];
    }
    return new Response(ok ? "ok" : "bad gateway", { status: ok ? 200 : 502 });
  };
  const fakeServers = (provider: CloudProvider): ServerSnapshotApi => ({
    findAppServers: async (): Promise<AppServer[]> =>
      Object.values(engine.state.servers)
        .filter((s): s is FakeServer => s?.provider === provider)
        .map((s) => ({ id: s.id, name: APP, status: "running" })),
    snapshotServer: async (serverId) => {
      events.push({ type: "snapshot", serverId });
      return { snapshotId: `snap-${serverId}` };
    },
    listSnapshots: async (serverId) => {
      listed.push(serverId);
      return (snapshotsOf[serverId] ?? []).map((id) => ({
        id,
        createdAt: "2026-10-01T00:00:00.000Z",
      }));
    },
    deleteSnapshot: async () => {
      throw new Error("deleteSnapshot is not implemented yet");
    },
    rebuild: async () => {
      throw new Error("rebuild is not implemented yet");
    },
    // The shutdown before a provider that cancels its servers cancels one.
    powerOff: async (serverId) => {
      poweredOff.push(serverId);
    },
    powerOn: async () => {
      throw new Error("powerOn is not implemented yet");
    },
    // Contabo's Terraform cannot remove a server, so its connector cancels it (ADR 0029, D10).
    cancelServer: async (serverId) => {
      events.push({ type: "cancel", serverId });
      return "2026-12-11";
    },
  });
  /** The servers shut down before their provider cancels them. */
  const poweredOff: string[] = [];
  /** Contabo's firewalls, which its connector applies (ADR 0029, D8): the old server's, if any. */
  const firewalls = new FakeFirewalls((op) => events.push({ type: "firewall", op }));
  const old = engine.state.servers.server;
  if (old !== undefined && cloudProvider(from).terraform.connectorFirewall) {
    firewalls.seed(fakeWantedFirewall(from, old.id));
  }
  let monotonic = 0;
  const ok = { configured: true, verify: async () => ({ ok: true, message: "ok" }) };
  const services: RetargetServices = {
    otherApps: look,
    engine: async () => engine,
    providers: byProvider(() => ok),
    cloudflare: fakeCloudflare(
      dns === "cloudflare"
        ? {
            records: [
              opscrewRecord(DOMAIN, "A", SERVER_IPV4),
              opscrewRecord(DOMAIN, "AAAA", SERVER_IPV6),
            ],
          }
        : {},
    ),
    github,
    tcpConnect: async () => true,
    remote: hosts.remote,
    servers: byProvider(({ id }) => fakeServers(id as CloudProvider)),
    catalogs: Object.fromEntries([euCatalog(), doEuCatalog()].map((c) => [c.provider, c])),
    firewalls: { contabo: firewalls },
    ...(edge === undefined ? {} : { edgeFetch: edgeApi.fetch, serverHost: certificateHost }),
    // A proxied Cloudflare domain resolves to the edge; otherwise to where the user points it.
    resolve: async (host) => {
      events.push({ type: "resolve", host });
      if (host !== DOMAIN) return [];
      if (edge?.kind === "records") return [edgeLeadsTo()];
      return dns === "cloudflare" || edge !== undefined ? ["104.16.0.1"] : [manual.ip];
    },
    sleep: async (ms) => {
      monotonic += ms;
    },
    now: () => monotonic,
  };
  return {
    env,
    paths,
    from,
    to,
    events,
    hosts,
    engine,
    github,
    fetch,
    services,
    manual,
    firewalls,
    poweredOff,
    look,
    snapshotsOf,
    listed,
    edgeApi,
    edgeLeadsTo,
    certificateHost,
  };
}

/** A provisioned project (git repo, plan, state, keys) with every fake a move talks to. */
export async function moveHarness(options: MoveHarnessOptions = {}) {
  const plan = movePlan(options);
  const project = await createProject(plan);
  const fakes = await moveFakes(
    project.root,
    { ...process.env, OPSCREW_HOME: join(project.root, ".home-opscrew") },
    options,
  );
  const { paths, events, hosts } = fakes;
  const reporter = new MemoryReporter();
  let seconds = 0;
  const clock: Clock = { now: () => new Date(Date.UTC(2026, 9, 13, 12, 0, seconds++)) };
  const audit = new MemoryAuditLog({ clock });
  const handler = new RecordingHandler(events);
  const approvals = new ApprovalGate({ handler, store: new MemoryApprovalStore(), audit, clock });
  const real = projectRunner();
  const runner = new ScriptedRunner(async (command, args, opts) =>
    command === "scp" ? hosts.scp(args) : real.run(command, args, opts),
  );
  const redactor = new Redactor();
  for (const [name, value] of Object.entries(TOKENS)) redactor.addLiteral(value, name);
  const deps: PhaseDeps = {
    paths,
    reporter,
    approvals,
    audit,
    state: new ProjectStateStore(paths.files.state, clock),
    costs: new CostLedger(paths.files.costs, clock),
    runner,
    fetch: fakes.fetch,
    streams: hosts.streams,
    env: fakes.env,
    clock,
    redactor,
    interactive: options.interactive ?? true,
    version: "0.0.0-test",
  };
  const confirm = async (preview: { name: string; resources: unknown[] }) => {
    events.push({ type: "confirm", name: preview.name, resources: preview.resources.length });
    return true;
  };
  /** Mutable flags of the simulated non-interactive CLI run. */
  const cli: CliFlags = {};
  // The certificate Fastly shows the server, and the server's own, as provision made them.
  if (moveEdgeOf(options.edgeDns)?.kind === "api") {
    const values = await ensureLocalOriginMtlsValues(deps, plan);
    fakes.edgeApi.install(values.ORIGIN_PULL_CERT, values.ORIGIN_TLS_CA_CERT);
  }
  if (deps.interactive === false) handler.answer = cliAnswer(() => cli);
  return {
    ...project,
    ...fakes,
    deps,
    plan,
    reporter,
    audit,
    handler,
    confirm,
    cli,
    newServer: NEW_SERVERS[fakes.to],
  };
}

export type MoveHarness = Awaited<ReturnType<typeof moveHarness>>;

/** A side of a move in the tests: a cloud provider, the user's own server, their Portainer. */
export type MoveSideKind = CloudProvider | "own" | "portainer";

/**
 * The target of a side `kind`, as a plan records it: {@link movePlan}'s server at a cloud
 * provider, the user's own server, or environment 3 of their Portainer, whose DNS records are
 * OpsCrew's unless `records` is false.
 */
export function targetOf(kind: MoveSideKind, records = true): DeployPlan["target"] {
  if (isCloudProvider(kind)) return movePlan({ from: kind }).target;
  switch (kind) {
    case "own":
      return {
        provider: "own",
        mode: "vps-compose",
        arch: "amd64",
        access: "public",
        edge: "caddy",
      };
    case "portainer":
      return {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 3,
        arch: "amd64",
        redeploy: "updater",
        web: records ? { mode: "caddy", records: true } : { mode: "caddy" },
      };
  }
}

/** The Portainer token {@link portainerServices}'s fake accepts (synthetic). */
export const PORTAINER_TOKEN = fakeSecret("generic-password", "portainer-token");
/** The certificate the fake Portainer presents. */
export const PORTAINER_CERT = fakeCertificate();

/**
 * The user's Portainer as a move reaches it: its API (`portainer`, by default a fresh
 * {@link fakePortainer} of environment 3 that accepts {@link PORTAINER_TOKEN}) and its Docker
 * proxy to `docker`, where the app's stack containers keep running once started (the fake runs
 * others to their end). `onStackCreate` runs once Portainer has created a stack.
 */
export function portainerServices(
  docker: FakeDocker,
  options: { portainer?: FakePortainer; onStackCreate?: () => void } = {},
): PortainerServices {
  const portainer = options.portainer ?? fakePortainer({ token: PORTAINER_TOKEN });
  const prefix = "/api/endpoints/3/docker";
  const request: PinnedRequest = async (init) => {
    const response = await portainer.request(init);
    if (init.method === "POST" && init.path.startsWith("/api/stacks/create/")) {
      options.onStackCreate?.();
    }
    return response;
  };
  const stream: PinnedStream = async (init) => {
    const path = init.path.slice(prefix.length);
    const id = /\/containers\/([^/?]+)\/start(?:\?|$)/.exec(path)?.[1];
    const container = id === undefined ? undefined : docker.containers.get(id);
    if (init.method === "POST" && container?.labels[COMPOSE_PROJECT_LABEL] === `opscrew-${APP}`) {
      container.state = "running";
      return { status: 204, headers: {}, body: Readable.from([]) };
    }
    return docker.request({
      method: init.method,
      path,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  };
  return {
    client: (endpoint, token, clientDeps) =>
      portainerClient(endpoint, token, { ...clientDeps, request, stream }),
    inspectCertificate: async () => PORTAINER_CERT,
    wait: { now: () => 0, sleep: async () => undefined },
  };
}
