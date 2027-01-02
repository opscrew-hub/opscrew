import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import type { ApprovalRequest, AppServer, CommandResult } from "@opscrew/contracts";
import { FAKE_ACCOUNT_ID, FAKE_ZONE_ID } from "@opscrew/connector-cloudflare/testing";
import { tfstateFile } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { DEPLOY_PAUSED_VARIABLE, renderDeployment } from "@opscrew/iac-templates";
import {
  type CloudProvider,
  type DeployPlan,
  DeployPlanSchema,
  isCloudProvider,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { expect } from "vitest";
import { networked } from "../../network/__fixtures__/plans";
import { giveUpExtraServer } from "../../provision/lost-extra";
import { writePromotion } from "../../promote/record";
import { setupThirdPartyEdge } from "../../provision/edge-origin-token";
import { ensureLocalOriginMtlsValues } from "../../provision/origin-tls";
import { deploymentRenderContext } from "../../provision/render";
import {
  ensureDeployKey,
  readServerAddresses,
  recordOwnServer,
  recordPortainerConnection,
  type ServerAddress,
  updateServerAddresses,
  writeRenderedFiles,
} from "../../shared";
import { recordGeneratedEntries } from "../../shared/app-secrets";
import {
  DOMAIN,
  ED25519,
  ED25519_FINGERPRINT,
  EDGE_ORIGIN_TOKEN,
  FakeHostServer,
  type MoveHarnessOptions,
  moveEdgeOf,
  moveHarness,
  OLD_IPV4,
  ownRunner,
  PORTAINER_CERT,
  PORTAINER_TOKEN,
  PORTAINER_URL,
  portainerServices,
  preparedServerFacts,
  ScriptedRunner,
  targetOf,
} from "../../testing";
import { abortRetarget } from "../abort";
import { finishRetarget } from "../finish";
import type { LostProbe, PortAnswer, WebAnswer, WebQuestion } from "../lost-check";
import { cloudFacts, cloudHosts } from "../network.fakes";
import { runRetarget } from "../run";
import type { RetargetOptions, RetargetResult, RetargetServices } from "../types";
import { DB_PASSWORD, NEW_IPV4, PORTAINER } from "./pairs";

/** The extra server the promoted database runs on: it still answers. */
export const DATA_IPV4 = "203.0.113.20";
/** Where the user's Portainer answers. */
export const PORTAINER_AT = new URL(PORTAINER_URL);
/** An extra server of the app that is lost too. */
const WORKER_IPV4 = "203.0.113.40";
const SINCE = "2026-10-13T11:00:00.000Z";
const FENCED = "2026-10-13T11:00:05.000Z";

type PlanWithoutNetwork = Omit<DeployPlan, "network">;

export interface LostWorldOptions extends Pick<MoveHarnessOptions, "dns" | "edgeDns" | "interactive" | "to"> {
  /**
   * What the app ran on, and lost (default: the user's own server). A cloud provider's: OpsCrew
   * created the server, and its provider deleted it (`w.listed` changes what it says).
   */
  from?: "own" | "portainer" | CloudProvider;
  /**
   * Where its PostgreSQL was: on the lost server with all its data (`lost`), or promoted to the
   * extra server `data` before, with the deploys paused as `opscrew db promote` leaves them.
   */
  db?: "lost" | "promoted";
  /**
   * OpsCrew also created the server `worker1` (at Hetzner, or the provider named), and its provider
   * deleted that one too. The user took it out of the plan already, as `opscrew provision
   * --server-lost worker1` asks.
   */
  worker?: boolean | CloudProvider;
  /**
   * The app's other servers, which run copies of it and still answer: each one's address by its
   * name. They are at the provider of the lost one.
   */
  copies?: Readonly<Record<string, string>>;
  /** Changes the plan the app was deployed with. */
  change?: (plan: PlanWithoutNetwork) => PlanWithoutNetwork;
}

/**
 * An app whose own server (or Portainer) is gone for good. Everything that would reach that server
 * throws and is listed in `touched`: its shells and Docker, its admin login and host adapter, its
 * HTTP, its Portainer. Only the questions of the look for the old server ({@link LostProbe}) reach
 * its address: they find silence, until a test puts something there (`ports`, `webs`, `keys`).
 */
export async function lostWorld(options: LostWorldOptions = {}) {
  const from = options.from ?? "own";
  const promoted = options.db === "promoted";
  const worker = options.worker !== undefined && options.worker !== false;
  const h = await moveHarness({
    ...(options.dns !== undefined ? { dns: options.dns } : {}),
    ...(options.edgeDns !== undefined ? { edgeDns: options.edgeDns } : {}),
    ...(options.interactive !== undefined ? { interactive: options.interactive } : {}),
    ...(isCloudProvider(from) ? { from } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
  });
  const { network: _none, ...live } = h.plan;
  const base: PlanWithoutNetwork = {
    ...live,
    target: targetOf(from),
    dns: options.edgeDns ?? { ...live.dns, proxied: false },
  };
  const placed: PlanWithoutNetwork = !promoted
    ? base
    : {
        ...base,
        servers: [
          {
            name: "data",
            target: {
              provider: "hetzner",
              mode: "vps-compose",
              location: "nbg1",
              serverType: "cx23",
              backups: true,
            },
          },
        ],
        services: base.services.map((service) =>
          service.name === "db"
            ? { ...service, server: "data", replica: { server: "app" } }
            : service,
        ),
        deployment: {
          ...base.deployment,
          placement: { ...base.deployment.placement, db: "data" },
          replicas: { db: { server: "app", major: 17, fencedAt: FENCED } },
        },
      };
  const copies = options.copies ?? {};
  const { edge: _edge, ...beside } = placed.target as Record<string, unknown>;
  const copied: PlanWithoutNetwork =
    options.copies === undefined
      ? placed
      : {
          ...placed,
          app: { ...placed.app, servers: Object.keys(copies) },
          servers: [
            ...(placed.servers ?? []),
            ...Object.keys(copies).map((name) => ({
              name,
              target: beside as unknown as NonNullable<DeployPlan["servers"]>[number]["target"],
            })),
          ],
        };
  const changed = options.change?.(copied) ?? copied;
  const { plan, privateKeys } = promoted || options.copies !== undefined
    ? networked(changed, { app: { udpPortsInUse: [], wireguardInterfaces: [] } })
    : { plan: DeployPlanSchema.parse(changed), privateKeys: {} };
  await writeArtifact("plan", h.paths.files.plan, plan);

  // What this computer keeps of the deployment.
  const { ipv6 } = h.engine.state.servers.server ?? {};
  const address: ServerAddress = {
    ipv4: OLD_IPV4,
    ...(isCloudProvider(from) && ipv6 !== undefined ? { ipv6 } : {}),
  };
  await updateServerAddresses(h.paths, (current) => ({
    ...current,
    deployment: address,
    ...(promoted || worker || options.copies !== undefined
      ? {
          servers: {
            ...Object.fromEntries(Object.entries(copies).map(([name, ipv4]) => [name, { ipv4 }])),
            ...(promoted ? { data: { ipv4: DATA_IPV4 } } : {}),
            ...(worker ? { worker1: { ipv4: WORKER_IPV4 } } : {}),
          },
        }
      : {}),
  }));
  if (from === "own") {
    await recordOwnServer(h.paths, {
      host: OLD_IPV4,
      port: 22,
      user: "root",
      agent: true,
      reachable: true,
      serve: "dns-only",
      hostKey: ED25519_FINGERPRINT,
    });
  } else if (from === "portainer") {
    await recordPortainerConnection(h.paths, {
      url: PORTAINER_URL,
      certFingerprint: PORTAINER_CERT.fingerprint,
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "caddy", records: true },
      created: { stacks: [{ id: 7, name: "opscrew-shop", role: "app" }], volumes: [] },
    });
    h.deps.redactor.addLiteral(PORTAINER_TOKEN, "PORTAINER_API_KEY");
    h.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
  }
  await writeFile(
    h.paths.files.knownHosts,
    [OLD_IPV4, NEW_IPV4, ...Object.values(copies)]
      .map((ip) => `${ip} ssh-ed25519 ${ED25519}\n`)
      .join(""),
  );
  await writeFile(
    `${h.paths.projectHomeDir}/generated_values.json`,
    `${JSON.stringify({
      dbPassword: DB_PASSWORD,
      ...(moveEdgeOf(options.edgeDns)?.kind === "origin"
        ? { edgeOriginToken: { current: EDGE_ORIGIN_TOKEN } }
        : {}),
      env: Object.fromEntries(
        plan.app.env
          .filter((each) => each.source === "generated")
          .map((each) => [each.name, DB_PASSWORD]),
      ),
      ...(promoted
        ? { services: { db: { "replicator-password": randomBytes(16).toString("hex") } } }
        : {}),
    })}\n`,
  );
  if (moveEdgeOf(options.edgeDns)?.kind === "api") {
    const values = await ensureLocalOriginMtlsValues(h.deps, plan);
    h.edgeApi.install(values.ORIGIN_PULL_CERT, values.ORIGIN_TLS_CA_CERT);
  }
  if (Object.keys(privateKeys).length > 0) {
    await recordGeneratedEntries(h.deps, "network", privateKeys);
  }

  // A server OpsCrew created is in the infrastructure state, with what else its module made. Any
  // other old side is no module there, and the app's records name its address.
  const created = isCloudProvider(from) ? h.engine.state.servers.server : undefined;
  if (created === undefined) {
    h.engine.state.servers = {};
    if (h.engine.state.dns !== undefined) h.engine.state.dns = OLD_IPV4;
  } else {
    h.engine.gone.add(created.id);
    await publishInfrastructure(h, plan);
  }
  if (worker) {
    const provider = typeof options.worker === "string" ? options.worker : "hetzner";
    h.engine.addExtra({ name: "worker1", provider, gone: true });
    if (created === undefined) await publishInfrastructure(h, plan);
  }
  h.engine.stateFile = tfstateFile(h.paths);
  /** What the old server's provider lists of it, or the error of its API. */
  const provider = { lists: [] as AppServer[] | Error };

  /** Every call that reached for the old side, other than the look for it. */
  const touched: string[] = [];
  /** Set once the old side runs again: its shells and logins answer as before. */
  const old = { back: false };
  const reach = (what: string): void => {
    if (old.back) return;
    touched.push(what);
    throw new Error(`${what}: the lost server was asked`);
  };
  const { hosts } = h;
  Object.assign(hosts.host(OLD_IPV4), { app: false, caddy: false, db: "orders before the loss" });
  hosts.services = promoted ? [] : ["db"];
  const remote: NonNullable<RetargetServices["remote"]> = (ip) => {
    const shell = hosts.remote(ip);
    if (ip !== OLD_IPV4) return shell;
    return {
      ...shell,
      run: async (...args) => {
        reach("ssh as deploy");
        return shell.run(...args);
      },
    };
  };
  const names = (args: readonly string[]) => args.some((arg) => arg.includes(OLD_IPV4));
  h.deps.streams = {
    open: (command, args, runOptions) => {
      if (names(args)) reach("its Docker");
      return hosts.streams.open(command, args, runOptions);
    },
  };

  /** What answers at an address, by `<host>:<port>` (`github.com` answers; else silence). */
  const ports = new Map<string, PortAnswer>([
    ["github.com:22", "open"],
    ["github.com:443", "open"],
  ]);
  const webs = new Map<string, WebAnswer>();
  /** Each question of the look, in order. */
  const asked: string[] = [];
  const probe: LostProbe = {
    port: async (host, port) => {
      asked.push(`${host}:${port}`);
      return ports.get(`${host}:${port}`) ?? "silent";
    },
    web: async (question: WebQuestion) => {
      asked.push(`${question.address}:${question.port}`);
      return webs.get(`${question.address}:${question.port}`) ?? { kind: "silent" };
    },
  };
  /** The host keys `ssh-keyscan` reads at the old server's address, once something listens. */
  const keys = { at: [{ type: "ssh-ed25519", key: ED25519 }] };
  const previous = h.deps.runner;
  h.deps.runner = new ScriptedRunner(async (command, args, runOptions): Promise<CommandResult> => {
    if (command === "ssh-keyscan") {
      if (names(args) && ports.get(`${OLD_IPV4}:22`) !== "open") reach("ssh-keyscan");
      return ownRunner(names(args) ? keys.at : undefined).run(command, args, runOptions);
    }
    if (command === "ssh" && args.some((arg) => arg.startsWith("root@"))) {
      if (names(args)) reach("ssh as root");
      return ownRunner().run(command, args, runOptions);
    }
    if (["ssh", "scp"].includes(command) && names(args)) reach(command);
    return previous.run(command, args, runOptions);
  });
  const fetch = h.deps.fetch;
  h.deps.fetch = async (input, init) => {
    if (String(input).includes(OLD_IPV4)) reach("its HTTP");
    // The app's domain still leads to the server that is gone.
    const at =
      options.edgeDns !== undefined
        ? h.edgeLeadsTo()
        : h.engine.state.dns === undefined
          ? h.manual.ip
          : h.engine.dnsServer()?.ipv4;
    if (new URL(String(input)).hostname === DOMAIN && at === OLD_IPV4 && !old.back) {
      throw new TypeError("fetch failed");
    }
    return fetch(input, init);
  };

  const factsOf = (name: string) =>
    cloudFacts({ publicKey: plan.network?.members.find((member) => member.name === name)?.publicKey });
  const net = cloudHosts({
    [DATA_IPV4]: factsOf("data"),
    ...Object.fromEntries(Object.entries(copies).map(([name, ip]) => [ip, factsOf(name)])),
  });
  const guarded = <T extends { inspect: unknown; apply: unknown }>(adapter: T): T =>
    new Proxy(adapter, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          if ((args[0] as { host?: string } | undefined)?.host === OLD_IPV4) {
            reach(`its host adapter's ${String(key)}`);
          }
          return value.apply(target, args) as unknown;
        };
      },
    });
  const ownHost = new FakeHostServer(preparedServerFacts(h.paths.projectId));
  /** The environments the user's Portainer lists, once it answers. */
  const environments = { ids: [] as number[] };
  const listing = (id: CloudProvider) => {
    const api = h.services.servers?.[id];
    if (api === undefined || created === undefined || id !== created.provider) return api;
    return {
      ...api,
      findAppServers: async (...args: Parameters<typeof api.findAppServers>) => {
        if (provider.lists instanceof Error) throw provider.lists;
        const made = await api.findAppServers(...args);
        return [...provider.lists, ...made.filter((server) => server.id !== created.id)];
      },
    };
  };
  const services: RetargetServices = {
    ...h.services,
    servers: Object.fromEntries(
      Object.keys(h.services.servers ?? {}).map((id) => [id, listing(id as CloudProvider)]),
    ),
    remote,
    lostProbe: probe,
    serverHost: guarded(options.edgeDns === undefined ? net.adapter : h.certificateHost),
    own: { host: guarded(ownHost), homeDir: h.root },
    portainer: {
      client: () =>
        new Proxy({} as ReturnType<NonNullable<NonNullable<RetargetServices["portainer"]>["client"]>>, {
          get(_target, key) {
            if (key === "then") return undefined;
            return async () => {
              if (key === "listEnvironments") return environments.ids.map((id) => ({ id }));
              return reach(`its Portainer's ${String(key)}`);
            };
          },
        }),
      inspectCertificate: async () => PORTAINER_CERT,
      wait: { now: () => 0, sleep: async () => undefined },
    },
    tcpConnect: async (host) => {
      if (host === OLD_IPV4) reach("a connection to a port");
      return true;
    },
  };

  if (promoted) {
    h.github.variables.set(
      DEPLOY_PAUSED_VARIABLE,
      JSON.stringify({ "shop/prod": { reason: "promote", since: SINCE, db: "db" } }),
    );
  }
  Object.assign(h.github, {
    fileText: async (_owner: string, _repo: string, path: string, ref: string) =>
      h.git(h.bare, "show", `${ref}:${path}`).catch(() => undefined),
  });
  /** Commits what this computer has, and merges it into `main` on GitHub. */
  const merge = async () => {
    await h.git(h.root, "add", "opscrew");
    const status = await h.git(h.root, "status", "--porcelain", "--untracked-files=no");
    if (status !== "") await h.git(h.root, "commit", "-q", "-m", "the app's deployment");
    await h.git(h.root, "push", "-q", "-f", h.bare, "HEAD:refs/heads/main");
  };

  const lose: RetargetOptions = {
    to: "digitalocean",
    serverLost: "app",
    ...(promoted ? {} : { empty: ["db"] }),
  };
  const move = (more: RetargetOptions = {}): Promise<RetargetResult> =>
    runRetarget(h.deps, { services, ...more });
  return {
    ...h,
    plan,
    services,
    net,
    ownHost,
    touched,
    old,
    ports,
    webs,
    keys,
    environments,
    /** What the lost server's provider lists: nothing, until a test says otherwise. */
    provider,
    /** The lost server OpsCrew created, as its provider lists it. */
    server: { id: created?.id ?? "", name: "shop", status: "off" } satisfies AppServer,
    asked,
    /** The lost server's host key, as its login's record has it. */
    oldHostKey: ED25519_FINGERPRINT,
    merge,
    /** Runs `opscrew provision --server-lost worker1` with this world's services. */
    giveUpWorker: (confirmOff?: string) =>
      giveUpExtraServer(h.deps, { name: "worker1", services, confirmOff }),
    /** The options that start this world's move. */
    lose,
    /** Runs `opscrew retarget` with this world's services. */
    move,
    /** Starts the move, and runs it again after each merge until it switched. */
    async settle(start: RetargetOptions = lose): Promise<RetargetResult> {
      let result = await move(start);
      for (let run = 0; run < 3 && !result.done; run++) {
        await merge();
        result = await move();
      }
      return result;
    },
    requests: (kind: ApprovalRequest["kind"]) =>
      h.handler.requests.filter((request) => request.kind === kind),
  };
}

/** The app's root module, as `opscrew provision` wrote it here and its pull request merged it. */
async function publishInfrastructure(
  h: Awaited<ReturnType<typeof moveHarness>>,
  plan: DeployPlan,
): Promise<void> {
  const zoneName = DOMAIN.split(".").slice(-2).join(".");
  const cloudflare =
    plan.dns.provider === "cloudflare"
      ? { zoneId: FAKE_ZONE_ID, zoneName, accountId: FAKE_ACCOUNT_ID }
      : undefined;
  const rendered =
    cloudflare === undefined ? plan : { ...plan, dns: { ...plan.dns, zone: zoneName } };
  const files = renderDeployment(
    rendered,
    await deploymentRenderContext(h.deps, {
      plan: rendered,
      requirements: undefined,
      github: { owner: "acme", repo: "shop" },
      deployPublicKey: (await ensureDeployKey(h.deps.paths, h.deps.redactor)).publicKeyOpenSsh,
      cloudflare,
      thirdPartyEdge: await setupThirdPartyEdge(h.deps, plan, h.services, "opscrew provision"),
    }),
  ).filter((file) => file.kind === "infra");
  await writeRenderedFiles(h.root, files, { version: h.deps.version });
  await h.git(h.root, "add", ...files.map((file) => file.path));
  await h.git(h.root, "commit", "-q", "-m", "the app's infrastructure");
  await h.git(h.root, "push", "-q", h.bare, "HEAD:refs/heads/main");
}

/** `plan` with the crash-loop rollback on, as a world's `change`. */
export const withCrashLoopRollback = (plan: PlanWithoutNetwork): PlanWithoutNetwork => ({
  ...plan,
  scaling: DeployPlanSchema.parse({
    ...plan,
    scaling: { crashLoopRollback: { app: plan.app.name, environment: "prod" } },
  }).scaling,
});

export type LostWorld = Awaited<ReturnType<typeof lostWorld>>;

/** SSH at the lost server's address, as the look for it asks. */
export const SSH = `${OLD_IPV4}:22`;

export const planOf = (w: LostWorld) => readArtifact("plan", w.paths.files.plan);
export const finish = (w: LostWorld, confirm = async () => false) =>
  finishRetarget(w.deps, { services: w.services, confirm });
export const abort = (w: LostWorld) =>
  abortRetarget(w.deps, { services: w.services, confirm: async () => true });
/** The plan and this computer's records of the servers: what a refusal leaves as it was. */
export async function snapshot(w: LostWorld): Promise<string> {
  const { retarget, ...addresses } = await readServerAddresses(w.paths);
  return JSON.stringify([
    await readFile(w.paths.files.plan, "utf8"),
    addresses,
    Object.keys(retarget ?? {}),
  ]);
}

/** Nothing was created, stored, deployed or recorded, and the old side was not asked. */
export async function expectUntouched(w: LostWorld, before: string): Promise<void> {
  expect(w.engine.applied).toEqual([]);
  expect(w.github.secrets.size).toBe(0);
  expect(w.github.runs).toEqual([]);
  expect(w.net.applies).toEqual([]);
  expect(await snapshot(w)).toBe(before);
  expect(w.touched).toEqual([]);
}

/** What a run of the move broke off with. */
export async function broken(w: LostWorld, options: RetargetOptions = {}): Promise<string> {
  const error = await w.move(options).then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  const { message, hint } = error as Error & { hint?: string };
  return `${message} ${hint ?? ""}`;
}

/** What `w`'s move to a Portainer needs, with the version recorded last; the options that start it. */
export async function toPortainer(w: LostWorld): Promise<RetargetOptions> {
  w.services.portainer = portainerServices(w.hosts.docker(PORTAINER));
  w.deps.redactor.addLiteral(PORTAINER_TOKEN, "PORTAINER_API_KEY");
  w.deps.env.PORTAINER_API_KEY = PORTAINER_TOKEN;
  w.deps.env.OPSCREW_GHCR_READ_TOKEN = fakeSecret("github-token", "ghcr read token");
  w.deps.env.OPSCREW_REPO_READ_TOKEN = fakeSecret("github-token", "repo read token");
  // Nothing builds the app for a Portainer, so it starts with the version recorded last.
  await writePromotion(w.paths, {
    digest: `sha256:${"a".repeat(64)}`,
    source: "staging",
    runUrl: "https://github.com/acme/shop/actions/runs/7",
    at: "2026-10-01T10:00:00.000Z",
    services: ["db"],
  });
  return {
    ...w.lose,
    to: "portainer",
    portainer: {
      url: PORTAINER_URL,
      certFingerprint: PORTAINER_CERT.fingerprint,
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "caddy" },
    },
    portainerAddress: { ipv4: NEW_IPV4 },
  };
}
