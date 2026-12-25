import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FAKE_ACCOUNT_ID } from "@opscrew/connector-cloudflare/testing";
import {
  type ApplyOptions,
  type ApplyResult,
  type AppRecord,
  appDirs,
  type DesiredHost,
  EDGE_DIR,
  EDGE_PROJECT,
  type HomeNetwork,
  type HostFacts,
  HostFactsSchema,
  type HostPlan,
  type HostStepId,
  hostPlanHash,
  linuxGsmUser,
  planHost,
  SHARED_DIRS,
  sshdDropIn,
  tunnelProject,
  webFilterFileHashes,
} from "@opscrew/connector-ssh-host";
import type {
  CommandResult,
  IacApplyResult,
  IacApproval,
  IacEngine,
  IacInitOptions,
  IacRunOptions,
  PlanSummary,
  RemoteExec,
  ResourceChange,
} from "@opscrew/contracts";
import { NodeCommandRunner, type ProjectPaths } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { selfHostedServices } from "../design/sizing";
import {
  generateEd25519KeyPair,
  type HostAdapterApi,
  knownHostsName,
  type OwnServerConnection,
  readOwnServer,
  recordOwnServer,
  type SharesReference,
  updateServerAddresses,
} from "../shared";
import { firstAppPaths } from "../shares/reference";
import { asProvisioned, fakeCloudflare, SERVER_IPV4, testPlan } from "./deploy";
import { createTestPhaseDeps, ScriptedRunner, type TestPhaseDeps } from "./deps";
import { applyPlatformRunners } from "./platform-runners";
import { noProviderSchemas, plainStateResources } from "./state";
import { freshTuning, tunedFacts } from "./tuning";

/** The user's own server: a documentation address (RFC 5737), public. */
export const OWN_IPV4 = "203.0.113.20";
/** A home server's LAN address (not public). */
export const LAN_IPV4 = "192.168.1.20";
/** The home's public IPv4 address as a home server sees it (RFC 5737): never shown when proxied. */
export const HOME_IPV4 = "198.51.100.7";
/** The home server's stable global IPv6 address (RFC 3849): never shown when proxied. */
export const HOME_IPV6 = "2001:db8:1:2::30";

/**
 * What `detectHomeNetwork` reads on a home server at {@link LAN_IPV4} behind its router: both
 * sources see {@link HOME_IPV4}, the stable IPv6 address is {@link HOME_IPV6}, and the hops after
 * the router are public. `over` replaces whole parts.
 */
export function homeNetworkFacts(over: Partial<HomeNetwork> = {}): HomeNetwork {
  return {
    lan: { address: LAN_IPV4, prefix: 24, interface: "eth0", gateway: "192.168.1.1" },
    ipv4: { route: true, cloudflare: HOME_IPV4, aws: HOME_IPV4 },
    ipv6: { state: "present", stable: HOME_IPV6 },
    hops: ["192.168.1.1", "203.0.113.1", "203.0.113.9"],
    tools: ["curl", "tracepath"],
    ...over,
  };
}
export const TUNNEL_ID = "6f1f3a2e-7b1c-4d2e-9f00-112233445566";
/** The Cloudflare account of the fake zone (the one `fakeSharedCloudflare`'s zone is in). */
export const ACCOUNT_ID = FAKE_ACCOUNT_ID;

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

/** An SSH public key blob (wire format) of `type`, deterministic from `seed`. Not a secret. */
export function hostKeyBlob(type = "ssh-ed25519", seed = "own-server"): string {
  const name = Buffer.from(type);
  const key = createHash("sha256").update(seed).digest();
  const length = (n: number) => {
    const out = Buffer.alloc(4);
    out.writeUInt32BE(n);
    return out;
  };
  return Buffer.concat([length(name.length), name, length(key.length), key]).toString("base64");
}

/** The fingerprint OpenSSH prints for a key blob. */
export function fingerprintOf(blob: string): string {
  return `SHA256:${createHash("sha256").update(Buffer.from(blob, "base64")).digest("base64").replace(/=+$/, "")}`;
}

export const ED25519 = hostKeyBlob("ssh-ed25519", "own-server");
export const RSA = hostKeyBlob("ssh-rsa", "own-server-rsa");
export const ED25519_FINGERPRINT = fingerprintOf(ED25519);

export interface OwnPlanOptions {
  access?: "public" | "tunnel";
  arch?: "amd64" | "arm64";
  /** Default `shop.example.com` on Cloudflare; `null` for no domain. */
  domain?: string | null;
  /** Behind Cloudflare's proxy (default true); false serves the domain with DNS only. */
  proxied?: boolean;
  /** Self-hosted Postgres (default true), which derives `DATABASE_URL`. */
  postgres?: boolean;
  /**
   * Portainer on: `local` (reached through SSH only) or `subdomain` (on `portainer.example.com`
   * behind Cloudflare Access, a tunnel in either mode).
   */
  portainer?: "local" | "subdomain";
  /** Record an apply in `deployment`, as provision does. */
  deployed?: boolean;
}

/** A valid own-server `opscrew/plan.yaml` for the `shop` app. */
export function ownPlan(o: OwnPlanOptions = {}): DeployPlan {
  const domain = o.domain === undefined ? "shop.example.com" : o.domain;
  const postgres = o.postgres ?? true;
  return DeployPlanSchema.parse({
    schemaVersion: 1,
    createdAt: "2026-10-14T10:00:00.000Z",
    updatedAt: "2026-10-14T10:00:00.000Z",
    app: {
      name: "shop",
      port: 3000,
      healthPath: "/api/health",
      env: [
        ...(postgres ? [{ name: "DATABASE_URL", secret: true, source: "derived" }] : []),
        { name: "SESSION_SECRET", secret: true, source: "generated" },
      ],
    },
    target: {
      provider: "own",
      mode: "vps-compose",
      arch: o.arch ?? "amd64",
      access: o.access ?? "public",
    },
    services: selfHostedServices({ postgres, redis: false }),
    externalServices: [],
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [
        {
          item: "Your own server (you already pay for it)",
          monthly: { amount: 0, currency: "EUR" },
        },
      ],
      pricesIncludeVat: false,
      source: "live",
      asOf: "2026-10-14T00:00:00.000Z",
    },
    codeChanges: [],
    infra: { engine: "tofu" },
    dns: domain
      ? {
          provider: "cloudflare",
          domain,
          proxied: o.proxied ?? true,
          www: false,
          ...(o.portainer === "subdomain" ? { zone: "example.com" } : {}),
        }
      : { provider: "none", proxied: false },
    cicd: { provider: "github-actions", registry: "ghcr", branch: "main" },
    security: {},
    ...(o.portainer === "subdomain"
      ? {
          portainer: {
            enabled: true,
            version: "2.33.1",
            access: "subdomain",
            hostname: "portainer.example.com",
            allowedEmails: ["owner@example.com"],
          },
        }
      : o.portainer === "local"
        ? { portainer: { enabled: true, version: "2.45.2", access: "local" } }
        : {}),
    ...(o.deployed ? { deployment: { lastApplyAt: "2026-10-14T11:00:00.000Z" } } : {}),
  });
}

const ADDON = {
  installed: false,
  composeSha256: null,
  running: false,
  secretFile: false,
  dataVolume: false,
  tunnelId: null,
};

export interface FactsOptions {
  user?: string;
  privilege?: HostFacts["privilege"];
  arch?: string;
  sshPorts?: number[];
  addresses?: HostFacts["addresses"];
  /** Extra listeners (for example a web server on port 80). */
  listeners?: HostFacts["listeners"];
  loginUsers?: HostFacts["loginUsers"];
  /** Memory in GiB (default 4). */
  memoryGb?: number;
}

/** A fresh Ubuntu 24.04 server as `inspectHost` reports it: nothing of OpsCrew's is there yet. */
export function freshFacts(o: FactsOptions = {}): HostFacts {
  const sshPorts = o.sshPorts ?? [22];
  const user = o.user ?? "root";
  return HostFactsSchema.parse({
    user,
    privilege: o.privilege ?? (user === "root" ? "root" : "sudo"),
    os: { id: "ubuntu", versionId: "24.04", prettyName: "Ubuntu 24.04.3 LTS" },
    arch: o.arch ?? "amd64",
    machine: o.arch === "arm64" ? "aarch64" : "x86_64",
    cpus: 2,
    avx: o.arch !== "arm64",
    memoryBytes: (o.memoryGb ?? 4) * 1024 ** 3,
    diskFreeBytes: 40 * 1024 ** 3,
    systemd: true,
    flock: true,
    addresses: o.addresses ?? [
      { interface: "eth0", family: "ipv4", address: OWN_IPV4, public: true },
    ],
    sshd: {
      ports: sshPorts,
      passwordAuthentication: true,
      kbdInteractiveAuthentication: false,
      permitRootLogin: "yes",
      authenticationMethods: "any",
      allowUsers: [],
      allowGroups: [],
      denyUsers: [],
      denyGroups: [],
      authorizedKeysCommand: false,
      allowTcpForwarding: "yes",
      dropInIncluded: true,
      dropIn: null,
      version: "9.6",
    },
    listeners: [
      ...sshPorts.map((port) => ({ proto: "tcp", address: "0.0.0.0", port, process: "sshd" })),
      ...(o.listeners ?? []),
    ],
    firewall: {
      ufw: "inactive",
      ufwRules: [],
      ufwDefaults: { incoming: "deny", outgoing: "allow", routed: "disabled" },
      foreign: [],
    },
    docker: {
      kind: "absent",
      version: null,
      running: false,
      composePlugin: false,
      buildxPlugin: false,
      conflicting: [],
      sources: [],
      daemonFlags: [],
      swarm: false,
    },
    containers: [],
    volumeProjects: [],
    directoryLogins: [],
    dpkgInterrupted: false,
    loginUsers: o.loginUsers ?? [
      { name: user, uid: user === "root" ? 0 : 1000, password: false, keys: true },
    ],
    deployUser: null,
    packages: { ufw: true, unattendedUpgrades: true, curl: true, fail2ban: false },
    autoUpgrades: false,
    autoUpgradesService: false,
    dockerDaemonJson: "absent",
    fail2ban: { active: false, jail: null, sshdJail: false },
    ready: false,
    dirs: SHARED_DIRS.map((path) => ({ path, kind: "absent" })),
    // The fake server reports no runtime files, so drift compares none unless a test adds them.
    runtimeFiles: [],
    apps: [],
    record: null,
    recordDamaged: false,
    pendingUndo: { sshd: false, ufw: false },
    tunnels: [],
    portainer: ADDON,
    webFilter: NO_WEB_FILTER,
    tuning: freshTuning(),
  });
}

/** What inspection reports for a server without OpsCrew's web filter, Docker on iptables. */
const NO_WEB_FILTER: HostFacts["webFilter"] = {
  backend: "iptables",
  files: { script: null, unit: null, dropIn: null },
  enabled: false,
  active: false,
  rules4: { chain: null, dockerUser: { exists: false, leading: [], jumps: 0 } },
};

type Params = Readonly<Record<string, string | number | boolean>>;

function paramsOf(plan: HostPlan, id: string): Params | undefined {
  return plan.steps.find((step) => step.id === id)?.params;
}

/** What inspection reports for a server with OpsCrew's web filter for these (sorted) ranges. */
export function filteredFacts(ipv4: string[]): HostFacts["webFilter"] {
  const hashes = webFilterFileHashes({ ipv4 });
  return {
    backend: "iptables",
    files: {
      script: hashes.script,
      unit: hashes.unit,
      dropIn: hashes.dropIn,
      nftDropIn: hashes.nftDropIn,
    },
    enabled: true,
    active: true,
    rules4: {
      chain: { sources: ipv4, dropsRest: true, other: 0 },
      dockerUser: { exists: true, leading: ["tcp/80", "tcp/443", "udp/443"], jumps: 3 },
    },
  };
}

/**
 * The shared folders and the folders of `app` as the host plan creates them (empty when new), and
 * the folders of the other apps already on the server (`before`).
 */
function preparedDirs(app: string, before: HostFacts["dirs"] = []): HostFacts["dirs"] {
  const own = appDirs(app);
  const made = [...SHARED_DIRS, own.app, own.data].map(
    (path) =>
      before.find((dir) => dir.path === path && dir.kind === "dir") ?? {
        path,
        kind: "dir" as const,
        owner: "deploy",
        group: "deploy",
        mode: "750",
        entries: 0,
      },
  );
  const others = before.filter(
    (dir) => dir.kind !== "absent" && !made.some((item) => item.path === dir.path),
  );
  return [...made, ...others];
}

/**
 * The facts of the server after the setup `plan` was applied to it, so the next inspection plans
 * no changes (what OpsCrew's host adapter leaves behind, as far as planning can tell).
 */
export function preparedFacts(before: HostFacts, plan: HostPlan): HostFacts {
  const claim = paramsOf(plan, "app-record") as Params;
  const app = String(claim.app);
  const words = (value: unknown) => String(value).split(" ").filter(Boolean);
  // The record the app-record step writes (hostnames and services come sorted in its params).
  const appRecord: AppRecord = {
    schemaVersion: 1,
    app,
    projectId: String(claim.projectId),
    state: "active",
    access: claim.access as AppRecord["access"],
    hostnames: words(claim.hostnames),
    folders: appDirs(app),
    composeProject: app,
    services: words(claim.services),
    memoryMb: Number(claim.memoryMb),
    deployKey: String(claim.deployKey),
    ...(claim.publicPorts === undefined ? {} : { publicPorts: words(claim.publicPorts) }),
    ...(claim.mailServer === true ? { mailServer: true as const } : {}),
    ...(claim.web === false ? { web: false as const } : {}),
  };
  const keys = String((paramsOf(plan, "deploy-key") as Params).keys).split("\n");
  const sshd = paramsOf(plan, "sshd") as Params;
  // A mail server's setup has no ufw step: mailcow manages the firewall's rules itself.
  const ufw = paramsOf(plan, "ufw");
  const tunnel = paramsOf(plan, "tunnel-connector");
  const ports =
    ufw === undefined ? (before.sshd?.ports ?? [22]) : String(ufw.sshPorts).split(" ").map(Number);
  // An app without a website adds no web rules; a true `web` keeps those that are there.
  const web = ufw?.web === true;
  const webRules =
    claim.web === false
      ? before.firewall.ufwRules.filter((rule) => rule.comment === "opscrew-web")
      : ["80/tcp", "443/tcp", "443/udp"].map((rule) => ({
          rule: `allow ${rule}`,
          comment: "opscrew-web",
        }));
  // The drop-in the sshd step writes for its parameters.
  const dropIn = sshdDropIn(sshd as unknown as Parameters<typeof sshdDropIn>[0]);
  const jail = [
    "# Managed by OpsCrew: brute-force protection for SSH.",
    "[sshd]",
    "enabled = true",
    `port = ${ports.join(",")}`,
    "backend = systemd",
    "maxretry = 5",
    "bantime = 1h",
    "",
  ].join("\n");
  const entry = (step: string, previous: Record<string, string | boolean>) => ({
    step,
    purpose: "setup",
    at: "2026-10-14T12:00:00.000Z",
    previous,
  });
  const tunnelOn = tunnel !== undefined && tunnel.remove !== true;
  // The web filter as the real adapter leaves it (or none when the plan removes it).
  const filter = paramsOf(plan, "web-filter");
  const webFilter =
    filter === undefined
      ? before.webFilter
      : filter.remove === true
        ? NO_WEB_FILTER
        : filteredFacts(String(filter.ipv4).split(" "));
  // The kernel settings the sysctl step raises, live and in OpsCrew's file.
  const raised = Object.fromEntries(
    String(paramsOf(plan, "sysctl")?.settings ?? "")
      .split(" ")
      .filter(Boolean)
      .map((setting) => {
        const [key = "", value = ""] = setting.split("=");
        return [key, Number(value)];
      }),
  );
  return HostFactsSchema.parse({
    ...before,
    sysctl: {
      live: { ...before.sysctl.live, ...raised },
      file: { ...before.sysctl.file, ...raised },
    },
    webFilter,
    sshd: {
      ...before.sshd,
      permitRootLogin: sshd.permitRootLogin,
      passwordAuthentication:
        sshd.disablePasswords === true ? false : before.sshd?.passwordAuthentication,
      kbdInteractiveAuthentication: false,
      dropIn,
    },
    firewall:
      ufw === undefined
        ? before.firewall
        : {
            ...before.firewall,
            ufw: "active",
            ufwRules: [
              ...ports.map((port) => ({ rule: `allow ${port}/tcp`, comment: "opscrew-ssh" })),
              ...(web ? webRules : []),
            ],
          },
    docker: {
      ...before.docker,
      kind: "docker-repo",
      version: "28.5.1",
      running: true,
      composePlugin: true,
      buildxPlugin: true,
    },
    deployUser: { groups: ["deploy", "docker"], keys },
    packages: { ...before.packages, fail2ban: true },
    autoUpgrades: true,
    autoUpgradesService: true,
    dockerDaemonJson: "opscrew",
    fail2ban: { active: true, jail, sshdJail: true },
    ready: true,
    // The other apps on the server keep their folders, records and tunnel connectors.
    dirs: preparedDirs(app, before.dirs),
    apps: [
      ...before.apps.filter((item) => item.name !== app),
      { name: app, record: appRecord },
    ].sort((a, b) => a.name.localeCompare(b.name)),
    record:
      before.record === null
        ? {
            schemaVersion: 1,
            apps: [app],
            opscrewVersion: "0.0.0-test",
            changes: [
              entry("deploy-user", { existed: false }),
              entry("runtime-dirs", { edge: "absent", apps: "absent", data: "absent" }),
            ],
          }
        : { ...before.record, apps: [...new Set([...before.record.apps, app])].sort() },
    tunnels: [
      ...before.tunnels.filter((item) => item.app !== app),
      ...(tunnelOn
        ? [
            {
              app,
              installed: true,
              composeSha256: sha256(String(tunnel.compose)),
              running: true,
              secretFile: true,
              dataVolume: false,
              tunnelId: String(tunnel.tunnelId),
            },
          ]
        : []),
    ].sort((a, b) => a.app.localeCompare(b.app)),
  });
}

/** The deploy key of another project's app on the server (a public key; not a secret). */
export const OTHER_DEPLOY_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHEROTHEROTHEROTHEROTHEROTHEROTHEROTHER opscrew-deploy";

export interface OtherAppOptions {
  /** Default `blog`. */
  app?: string;
  /** Default `<app>.example.com`; empty for an app without a domain. */
  hostnames?: string[];
  /** The sum of its memory limits in MB (default 512). */
  memoryMb?: number;
  /** The server before the app came (default: a fresh one). */
  facts?: HostFacts;
}

/**
 * `o.facts` after another project's app (`blog`) was set up and deployed there, served directly
 * (behind OpsCrew's web filter when the server has one, as the apps on a server share it): what
 * its host plan left ({@link preparedFacts}: its record, folders and deploy key, the shared parts
 * when missing) and its web container.
 */
export function withOtherApp(o: OtherAppOptions = {}): HostFacts {
  const before = o.facts ?? freshFacts();
  const app = o.app ?? "blog";
  const filter = before.webFilter.rules4.chain?.sources;
  const desired: DesiredHost = {
    app,
    projectId: `${app}-project`,
    repositoryUrl: `https://github.com/acme/${app}`,
    hostnames: o.hostnames ?? [`${app}.example.com`],
    services: [],
    memoryMb: o.memoryMb ?? 512,
    admin: { user: before.user, isRoot: before.privilege === "root" },
    deploy: { user: "deploy", publicKey: OTHER_DEPLOY_KEY },
    sshPort: before.sshd?.ports[0] ?? 22,
    hostKeyType: "ssh-ed25519",
    access: "public",
    ...(filter !== undefined ? { webFilter: { ipv4: filter } } : {}),
    disablePasswords: true,
  };
  const plan = planHost(before, desired, "opscrew provision");
  if (plan.findings.length > 0) throw new Error(plan.findings[0]?.message);
  const after = preparedFacts(before, plan);
  return HostFactsSchema.parse({
    ...after,
    containers: [
      ...after.containers,
      { name: `${app}-app-1`, project: app, ports: "", running: true },
    ],
  });
}

/**
 * A server OpsCrew prepared before for the app `shop` of the project `projectId`: Docker from
 * Docker's repository, the deploy user, the shared folders and the app's, the app's record and
 * OpsCrew's record of its changes.
 */
export function preparedServerFacts(projectId: string): HostFacts {
  const fresh = freshFacts();
  const entry = (step: string, previous: Record<string, string | boolean>) => ({
    step,
    purpose: "setup",
    at: "2026-10-14T12:00:00.000Z",
    previous,
  });
  const record: AppRecord = {
    schemaVersion: 1,
    app: "shop",
    projectId,
    state: "active",
    access: "public",
    hostnames: [],
    folders: appDirs("shop"),
    composeProject: "shop",
    services: [],
    memoryMb: 512,
    deployKey: "",
  };
  return HostFactsSchema.parse({
    ...fresh,
    docker: {
      ...fresh.docker,
      kind: "docker-repo",
      version: "28.5.1",
      running: true,
      composePlugin: true,
      buildxPlugin: true,
    },
    deployUser: { groups: ["deploy", "docker"], keys: [] },
    ready: true,
    dirs: preparedDirs("shop"),
    apps: [{ name: "shop", record }],
    record: {
      schemaVersion: 1,
      apps: ["shop"],
      opscrewVersion: "0.0.0-test",
      changes: [
        entry("deploy-user", { existed: false }),
        entry("runtime-dirs", { edge: "absent", apps: "absent", data: "absent" }),
      ],
    },
  });
}

/**
 * A server OpsCrew created as its deploy login inspects it with `rootImage`: `deploy` with root
 * through Docker, Docker running, the shared folders cloud-init made, and the records of the
 * apps from other repositories that share it (`apps`, see {@link secondAppRecord}).
 */
export function createdServerFacts(apps: readonly AppRecord[] = []): HostFacts {
  const fresh = freshFacts({ user: "deploy", privilege: "docker" });
  return HostFactsSchema.parse({
    ...fresh,
    docker: {
      ...fresh.docker,
      kind: "docker-repo",
      version: "28.5.1",
      running: true,
      composePlugin: true,
      buildxPlugin: true,
    },
    deployUser: { groups: ["deploy", "docker"], keys: [] },
    dirs: preparedDirs("shop"),
    apps: apps.map((record) => ({ name: record.app, record })),
  });
}

/**
 * The record of a second app (default `inventory`, from `github.com/example/inventory`) on the
 * server of the first app `shop`: active with 512 MB of limits, or with its data kept.
 */
export function secondAppRecord(
  o: { app?: string; memoryMb?: number; state?: AppRecord["state"] } = {},
): AppRecord {
  const app = o.app ?? "inventory";
  const kept = o.state === "data-kept";
  return {
    schemaVersion: 1,
    app,
    projectId: `${app}-project`,
    state: kept ? "data-kept" : "active",
    access: kept ? null : "web-filter",
    hostnames: kept ? [] : [`${app}.example.com`],
    folders: appDirs(app),
    composeProject: app,
    services: [],
    memoryMb: kept ? 0 : (o.memoryMb ?? 512),
    deployKey: kept ? "" : OTHER_DEPLOY_KEY,
    shares: { app: "shop" },
    repository: `https://github.com/example/${app}`,
  };
}

/** A second app on the first app's server, and the first app's repository on this computer. */
export interface SharedServerProject {
  /** The second app's deps: a fresh project whose `own` names the first app (`own.shares`). */
  deps: TestPhaseDeps;
  /** The second app's reference to the first app. */
  ref: SharesReference;
  /** The second app's recorded login (not joined yet). */
  own: OwnServerConnection;
  /** The first app's paths, in its own repository folder. */
  first: ProjectPaths;
  /** The content of the first app's deploy key file (synthetic): it must never leave that file. */
  firstKey: string;
}

/**
 * A first app `shop` provisioned on a Hetzner server at {@link SERVER_IPV4} (`plan`, default
 * {@link testPlan} deployed, proxied at `shop.example.com`) in a repository folder of its own, with
 * the web ports open as it asks unless it records otherwise, its address, deploy key (synthetic
 * content, its public half a real one made now) and the server's pinned host key ({@link ED25519})
 * on this computer; and a second app's project whose `own` names it, with its own deploy key. The
 * runner's `ssh-keyscan` answers `keys` (default: the pinned key).
 */
export async function sharedServerProject(
  o: { plan?: DeployPlan; keys?: readonly { type: string; key: string }[] } = {},
): Promise<SharedServerProject> {
  const deps = await createTestPhaseDeps({ runner: ownRunner(o.keys) });
  const ref: SharesReference = {
    root: await mkdtemp(join(tmpdir(), "opscrew-first-app-")),
    environment: "prod",
  };
  const first = firstAppPaths(deps.paths, ref);
  await writeArtifact(
    "plan",
    first.files.plan,
    asProvisioned(o.plan ?? testPlan({ deployed: true, domain: "shop.example.com" })),
  );
  await updateServerAddresses(first, (current) => ({
    ...current,
    deployment: { ipv4: SERVER_IPV4 },
  }));
  const firstKey = fakeSecret("private-key-pem", "first-app-deploy-key");
  await mkdir(dirname(first.files.deployKey), { recursive: true });
  await writeFile(first.files.deployKey, firstKey, { mode: 0o600 });
  const firstPublic = generateEd25519KeyPair("opscrew-deploy@shop").publicKeyOpenSsh;
  await writeFile(first.files.deployKeyPub, `${firstPublic}\n`);
  await writeFile(
    first.files.knownHosts,
    `${knownHostsName(SERVER_IPV4)} ssh-ed25519 ${ED25519}\n`,
  );
  await mkdir(dirname(deps.paths.files.deployKey), { recursive: true });
  await writeFile(deps.paths.files.deployKey, "placeholder for the second app's deploy key\n");
  await recordOwnServer(deps.paths, {
    host: SERVER_IPV4,
    port: 22,
    user: "deploy",
    agent: false,
    keyPath: deps.paths.files.deployKey,
    shares: ref,
  });
  const own = await readOwnServer(deps.paths);
  if (own === undefined) throw new Error("the second app's login was not recorded");
  return { deps, ref, own, first, firstKey };
}

/** The plan changes its `id` step (of `app`, for a step that names one). */
function changes(plan: HostPlan, id: HostStepId, app?: string): boolean {
  return plan.steps.some(
    (step) =>
      step.id === id && step.state === "change" && (app === undefined || step.params.app === app),
  );
}

/**
 * A LinuxGSM game server's service and environment file after `plan` removed it, and its files
 * and its user after a purge.
 */
function goneLinuxGsm(
  facts: HostFacts,
  plan: HostPlan,
): Pick<HostFacts, "linuxGsm" | "linuxGsmUsers"> {
  const removals = plan.steps.filter((s) => s.id === "linuxgsm" && s.state === "change");
  const removal = (app: string) => removals.find((s) => s.params.app === app);
  const left = (facts.linuxGsm ?? []).flatMap((install) => {
    const step = removal(install.app);
    if (step === undefined) return [install];
    const home = install.home && step.params.purgeData !== true;
    return home ? [{ app: install.app, unit: false, home }] : [];
  });
  const purged = new Set(
    removals
      .filter((s) => s.params.purgeData === true)
      .map((s) => linuxGsmUser(String(s.params.app))),
  );
  const users = (facts.linuxGsmUsers ?? []).filter((user) => !purged.has(user));
  return {
    linuxGsm: left.length > 0 ? left : undefined,
    linuxGsmUsers: users.length > 0 ? users : undefined,
  };
}

/**
 * The facts after the teardown `plan`: only what OpsCrew set up for the app goes (its Compose
 * project, its folder, its line of scheduled snapshots in deploy's crontab, its tunnel connector
 * and deploy key, Portainer and the edge with the last app, its record; its data, and its
 * snapshots and a Docker game's data folders and action log in its folder, only with
 * `deleteData`, else its record stays as data-kept), as the real adapter does. Other apps, and
 * containers, volumes and users OpsCrew did not create, stay.
 */
function tornDownFacts(before: HostFacts, plan: HostPlan): HostFacts {
  const f = structuredClone(before);
  const deleteData = plan.deleteData === true;
  const gone = new Set([
    plan.app,
    tunnelProject(plan.app),
    ...(paramsOf(plan, "edge") ? [EDGE_PROJECT] : []),
  ]);
  const own = appDirs(plan.app);
  f.containers = f.containers.filter((container) => !gone.has(container.project));
  // The edge's volumes go with the edge, the app's only with its data.
  f.volumeProjects = f.volumeProjects.filter(
    (project) => !(gone.has(project) && (project === EDGE_PROJECT || deleteData)),
  );
  // Without `deleteData` the app's snapshots and a Docker game's data folders stay, the only
  // things left in its folder.
  const kept = deleteData
    ? 0
    : (f.snapshotDirs.includes(plan.app) ? 1 : 0) +
      f.gameData.filter((item) => item.app === plan.app).length;
  if (deleteData) {
    f.snapshotDirs = f.snapshotDirs.filter((app) => app !== plan.app);
    f.gameData = f.gameData.filter((item) => item.app !== plan.app);
  }
  f.dirs = f.dirs
    .filter((dir) => (dir.path !== own.app || kept > 0) && !(deleteData && dir.path === own.data))
    .map((dir) =>
      gone.has(EDGE_PROJECT) && dir.path === EDGE_DIR
        ? { path: dir.path, kind: "absent" as const }
        : kept > 0 && dir.path === own.app
          ? { ...dir, entries: kept }
          : dir,
    );
  f.runtimeFiles = f.runtimeFiles.filter((file) => file.app !== plan.app);
  if (changes(plan, "app-dirs")) {
    f.snapshotSchedules = f.snapshotSchedules.filter((app) => app !== plan.app);
  }
  f.tunnels = f.tunnels.filter((tunnel) => tunnel.app !== plan.app);
  f.runners = f.runners.filter((runner) => !changes(plan, "github-runner", runner.app));
  Object.assign(f, goneLinuxGsm(f, plan));
  if (paramsOf(plan, "portainer") !== undefined) {
    f.portainer = { ...ADDON, dataVolume: deleteData ? false : f.portainer.dataVolume };
  }
  const keys = paramsOf(plan, "deploy-key");
  if (keys !== undefined && f.deployUser !== null) {
    f.deployUser.keys = String(keys.keys).split("\n").filter(Boolean);
  }
  const record = paramsOf(plan, "app-record");
  f.apps = f.apps.flatMap((app) => {
    if (app.name !== plan.app || record === undefined) return [app];
    if (record.keepData !== true) return [];
    const kept: AppRecord = {
      schemaVersion: 1,
      app: plan.app,
      projectId: String(record.projectId),
      state: "data-kept",
      access: null,
      hostnames: [],
      folders: own,
      composeProject: plan.app,
      services: [],
      memoryMb: 0,
      deployKey: "",
    };
    return [{ name: plan.app, record: kept }];
  });
  if (f.record !== null) f.record.apps = f.record.apps.filter((app) => app !== plan.app);
  return HostFactsSchema.parse(f);
}

/**
 * The facts after an undo plan: OpsCrew's host settings are reversed (Docker stays), and the
 * runners, the deploy user and OpsCrew's records go when the plan removes them.
 */
function undoneFacts(before: HostFacts, plan: HostPlan): HostFacts {
  const f = structuredClone(before);
  if (changes(plan, "deploy-user")) f.deployUser = null;
  f.runners = f.runners.filter((runner) => !changes(plan, "github-runner", runner.app));
  f.sshd = f.sshd === null ? null : { ...f.sshd, dropIn: null, permitRootLogin: "yes" };
  f.firewall = { ...f.firewall, ufw: "inactive", ufwRules: [] };
  f.fail2ban = { active: false, jail: null, sshdJail: false };
  f.autoUpgrades = false;
  f.dockerDaemonJson = "absent";
  Object.assign(f, goneLinuxGsm(f, plan));
  f.dirs = f.dirs.map((dir) =>
    (dir.entries ?? 0) === 0 ? { path: dir.path, kind: "absent" as const } : dir,
  );
  // /etc/opscrew goes, the records of apps removed with their data kept too, unless the undo keeps
  // them for what it leaves.
  if (changes(plan, "app-record")) {
    f.apps = [];
    f.record = null;
    f.ready = false;
  }
  return HostFactsSchema.parse(f);
}

/** One host apply the fake adapter received. */
export interface FakeApply {
  plan: HostPlan;
  options: ApplyOptions;
  /** What `verifyLogin` answered when the SSH or firewall step ran. */
  verified?: boolean;
}

/**
 * The host adapter over a fake server: `inspect` reports its facts; `apply` refuses a plan whose
 * hash is not the approved one (as the real adapter does), calls `verifyLogin` around the SSH and
 * firewall steps, and leaves the server as the plan would: prepared after a setup plan with the
 * app record ({@link preparedFacts}), unchanged after a Portainer or connector add-on, without the
 * app after a teardown and without OpsCrew's host settings after an undo. `detectHomeNetwork`
 * reports the scripted {@link FakeHostServer.homeNetwork}.
 */
export class FakeHostServer implements HostAdapterApi {
  readonly applies: FakeApply[] = [];
  inspections = 0;
  detections = 0;
  /** Thrown by the next `apply` (after its hash check), as a failing step would. */
  fail: Error | undefined;
  /** What `detectHomeNetwork` reports (for example {@link homeNetworkFacts}); unset, it throws. */
  homeNetwork: HomeNetwork | undefined;
  constructor(public facts: HostFacts = freshFacts()) {}

  async inspect(_remote: RemoteExec): Promise<HostFacts> {
    this.inspections++;
    return this.facts;
  }

  async detectHomeNetwork(_remote: RemoteExec): Promise<HomeNetwork> {
    this.detections++;
    if (this.homeNetwork === undefined) {
      throw new Error("the fake server has no home network scripted");
    }
    return this.homeNetwork;
  }

  async apply(_remote: RemoteExec, plan: HostPlan, options: ApplyOptions): Promise<ApplyResult> {
    if (options.approvedHash !== hostPlanHash(plan)) throw new Error("host plan hash mismatch");
    const record: FakeApply = { plan, options };
    this.applies.push(record);
    if (this.fail !== undefined) {
      const error = this.fail;
      this.fail = undefined;
      throw error;
    }
    const changes = plan.steps.filter((step) => step.state === "change");
    if (changes.some((step) => step.id === "sshd" || step.id === "ufw")) {
      record.verified = await options.verifyLogin();
    }
    this.facts = {
      ...this.facts,
      runners: await applyPlatformRunners(this.facts.runners, plan, options),
    };
    if (plan.purpose === "teardown") this.facts = tornDownFacts(this.facts, plan);
    else if (plan.purpose === "undo") this.facts = undoneFacts(this.facts, plan);
    else if (paramsOf(plan, "app-record") !== undefined) {
      this.facts = preparedFacts(this.facts, plan);
    }
    if (this.facts.tuning !== undefined) {
      this.facts = { ...this.facts, tuning: tunedFacts(this.facts.tuning, plan) };
    }
    return {
      applied: changes.map((step) => step.id),
      skipped: plan.steps.filter((step) => step.state !== "change").map((step) => step.id),
    };
  }
}

/** A remote shell that must never be used directly (the fake adapter does the work). */
export function unusedRemote(host: string): RemoteExec {
  return {
    host,
    run: async () => {
      throw new Error("the fake host adapter should have handled this");
    },
  };
}

/** One `plan` call of the {@link OwnEngine}. */
export interface OwnEnginePlan {
  planFile: string;
  destroy: boolean;
  env: Record<string, string | undefined>;
}

/**
 * IaC engine fake for own-server plans: the state's outputs change on apply (to `nextOutputs`, or
 * nothing after a removal plan), plans report `changes` (or, for a removal, one delete per
 * resource), and it writes a non-empty state file once something was applied, like a real engine.
 */
export class OwnEngine implements IacEngine {
  readonly info = { name: "tofu" as const, version: "1.13.1", binary: "/fake/tofu" };
  readonly calls: string[] = [];
  readonly plans: OwnEnginePlan[] = [];
  readonly applies: { planFile: string; approval: IacApproval; destroy: boolean }[] = [];
  /** Env of every init, plan, apply and output call. */
  readonly envs: Record<string, string | undefined>[] = [];
  statePath: string | undefined;
  #counter = 0;
  readonly #destroyFiles = new Set<string>();

  constructor(
    public changes: ResourceChange[],
    public nextOutputs: Record<string, unknown>,
    public state: Record<string, unknown> = {},
  ) {}

  async init(_dir: string, options?: IacInitOptions): Promise<void> {
    this.calls.push("init");
    if (options?.env) this.envs.push(options.env);
    if (options?.backendConfig?.path) this.statePath = String(options.backendConfig.path);
  }

  async validate() {
    this.calls.push("validate");
    return { valid: true, diagnostics: [] };
  }

  async plan(
    dir: string,
    planFile: string,
    options?: IacRunOptions & { destroy?: boolean },
  ): Promise<PlanSummary> {
    const destroy = options?.destroy === true;
    this.calls.push(destroy ? "plan-destroy" : "plan");
    this.plans.push({ planFile, destroy, env: { ...(options?.env ?? {}) } });
    const content = `fake own plan ${++this.#counter} ${destroy ? "destroy" : "apply"} for ${dir}`;
    await writeFile(planFile, content);
    if (destroy) this.#destroyFiles.add(planFile);
    const changes = destroy
      ? Object.keys(this.state).length > 0
        ? [
            {
              address: "module.dns.cloudflare_dns_record.a[0]",
              type: "cloudflare_dns_record",
              name: "a",
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              action: "delete" as const,
            },
          ]
        : []
      : this.changes;
    const count = (action: string) => changes.filter((c) => c.action === action).length;
    return {
      engine: this.info,
      dir,
      planFile,
      planHash: sha256(content),
      createdAt: "2026-10-14T12:00:00.000Z",
      changes,
      counts: {
        create: count("create"),
        update: count("update"),
        delete: count("delete"),
        replace: count("replace"),
      },
      hasDestroy: changes.some((c) => c.action === "delete" || c.action === "replace"),
      planJson: { format_version: "1.2", planned_values: { root_module: {} } },
    };
  }

  async apply(
    _dir: string,
    planFile: string,
    approval: IacApproval,
    options?: IacRunOptions,
  ): Promise<IacApplyResult> {
    this.calls.push("apply");
    if (options?.env) this.envs.push(options.env);
    if (sha256(await readFile(planFile)) !== approval.approvedPlanHash) {
      throw new Error("plan hash mismatch");
    }
    const destroy = this.#destroyFiles.has(planFile);
    this.applies.push({ planFile, approval, destroy });
    this.state = destroy ? {} : { ...this.nextOutputs };
    if (this.statePath !== undefined) {
      await mkdir(dirname(this.statePath), { recursive: true });
      await writeFile(this.statePath, JSON.stringify({ fake: true }));
    }
    return { ok: true, outputs: this.state, log: "Apply complete!" };
  }

  async output(_dir: string, options?: IacRunOptions): Promise<Record<string, unknown>> {
    this.calls.push("output");
    if (options?.env) this.envs.push(options.env);
    return this.state;
  }

  readonly providerSchemas = noProviderSchemas;
  readonly stateResources = plainStateResources;
  async untaint(): Promise<void> {}
  async stateRemove(_dir: string, _addresses: readonly string[]): Promise<void> {}
  async importResource(): Promise<void> {}
}

/** The DNS records an own public-mode plan creates. */
export const PUBLIC_CHANGES: ResourceChange[] = [
  {
    address: "module.dns.cloudflare_dns_record.a[0]",
    type: "cloudflare_dns_record",
    name: "a",
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    action: "create",
  },
];

/** The tunnel, its record and Access an own tunnel-mode plan creates. */
export const TUNNEL_CHANGES: ResourceChange[] = [
  ["module.tunnel", "cloudflare_zero_trust_tunnel_cloudflared", "this"],
  ["module.tunnel", "cloudflare_zero_trust_tunnel_cloudflared_config", "this"],
  ["module.access", "cloudflare_zero_trust_access_application", "ssh"],
].map(([module, type, name]) => ({
  address: `${module}.${type}.${name}`,
  type: type as string,
  name: name as string,
  provider: "registry.opentofu.org/cloudflare/cloudflare",
  action: "create" as const,
}));

/** Outputs of an applied public-mode configuration. */
export function publicOutputs(): Record<string, unknown> {
  return {
    server_ipv4: OWN_IPV4,
    server_ipv6: null,
    url: "https://shop.example.com",
    servers: { own: { ipv4: OWN_IPV4, ipv6: null } },
  };
}

/** Outputs of an applied tunnel-mode configuration, with its (synthetic) secrets. */
export function tunnelOutputs(secrets: {
  token: string;
  clientId: string;
  clientSecret: string;
}): Record<string, unknown> {
  return {
    url: "https://shop.example.com",
    tunnel_id: TUNNEL_ID,
    tunnel_token: secrets.token,
    ssh_hostname: "ssh-shop.example.com",
    deploy_service_token_client_id: secrets.clientId,
    deploy_service_token_client_secret: secrets.clientSecret,
  };
}

/** A Cloudflare fake whose zone names its account (tunnels and Access belong to it). */
export function ownCloudflare() {
  return fakeCloudflare();
}

/**
 * Real git for the project; `ssh-keyscan` answers with the given host keys (named like the real
 * tool: `[host]:port` on other ports than 22); `ssh` succeeds unless `ssh` answers otherwise.
 */
export function ownRunner(
  keys: readonly { type: string; key: string }[] = [{ type: "ssh-ed25519", key: ED25519 }],
  ssh: (args: readonly string[]) => CommandResult | undefined = () => undefined,
): ScriptedRunner {
  const real = new NodeCommandRunner();
  return new ScriptedRunner(async (command, args, options) => {
    if (command === "ssh-keyscan") {
      const host = args[args.length - 1] as string;
      const port = Number(args[args.indexOf("-p") + 1] ?? 22);
      const name = port === 22 ? host : `[${host}]:${port}`;
      return {
        exitCode: 0,
        stdout: `# ${host}:${port} SSH-2.0-OpenSSH_9.6\n${keys.map((k) => `${name} ${k.type} ${k.key}`).join("\n")}\n`,
        stderr: "",
      };
    }
    if (command === "ssh") return ssh(args) ?? { exitCode: 0, stdout: "", stderr: "" };
    return real.run(command, args, options);
  });
}

/** What Windows' built-in `ssh-keyscan` prints for a server that lists sntrup761 first. */
export const UNSUPPORTED_KEX =
  "choose_kex: unsupported KEX method sntrup761x25519-sha512@openssh.com";

/**
 * A computer whose `ssh-keyscan` cannot run the server's key exchange (it prints
 * {@link UNSUPPORTED_KEX} and no key), and whose `ssh` writes those of `keys` that its
 * `HostKeyAlgorithms` ask for into its `UserKnownHostsFile`, hashed as many systems write them,
 * then ends refused (255) like a login with no method. Every other command succeeds silently.
 */
export function unsupportedKexRunner(
  keys: readonly { type: string; key: string }[] = [],
): ScriptedRunner {
  return new ScriptedRunner(async (command, args) => {
    if (command === "ssh-keyscan")
      return { exitCode: 0, stdout: "", stderr: `${UNSUPPORTED_KEX}\n` };
    if (command !== "ssh") return { exitCode: 0, stdout: "", stderr: "" };
    const option = (name: string) =>
      args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
    const file = option("UserKnownHostsFile")?.replace(/^"|"$/g, "");
    const asked = option("HostKeyAlgorithms")?.split(",") ?? [];
    const lines = keys
      .filter((k) => asked.includes(k.type))
      .map((k) => `|1|c2FsdA==|aGFzaA== ${k.type} ${k.key}`);
    if (file !== undefined && lines.length > 0) await writeFile(file, `${lines.join("\n")}\n`);
    return { exitCode: 255, stdout: "", stderr: "opscrew-hostkey@host: Permission denied (none)." };
  });
}

/** Writes a placeholder private key file (never a real key) at `~/.ssh/<name>` under `home`. */
export async function placeholderKey(home: string, name = "id_ed25519"): Promise<string> {
  const file = join(home, ".ssh", name);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, "placeholder for a key file path; OpsCrew never reads it\n", {
    mode: 0o600,
  });
  return file;
}
