import { createHash } from "node:crypto";
import {
  COMPOSE_PROJECT_LABEL,
  type PinnedRequest,
  type PinnedRequestInit,
} from "@opscrew/connector-portainer";
import { type DeployPlan, DeployPlanSchema, type PortainerWeb } from "@opscrew/plan-schema";
import { testPlan } from "./deploy";

/** Portainer's address: it must never be printed, audited, committed or sent to GitHub. */
export const PORTAINER_HOST = "nas-portainer.home.arpa";
export const PORTAINER_URL = `https://${PORTAINER_HOST}:9443`;

export interface PortainerPlanOptions {
  web?: PortainerWeb;
  redeploy?: "updater" | "cloudflare";
  /** The app's domain on Cloudflare (default `shop.example.com`); `null` for none. */
  domain?: string | null;
  postgres?: boolean;
  deployed?: boolean;
  www?: boolean;
  environmentId?: number;
  arch?: "amd64" | "arm64";
}

/** A valid `opscrew/plan.yaml` for the user's Portainer (the same app as {@link testPlan}). */
export function portainerPlan(options: PortainerPlanOptions = {}): DeployPlan {
  const web = options.web ?? { mode: "tunnel" };
  const domain = options.domain === undefined ? "shop.example.com" : options.domain;
  const base = testPlan({
    ...(domain !== null ? { domain } : {}),
    postgres: options.postgres ?? true,
    deployed: options.deployed ?? false,
    www: options.www ?? false,
  });
  return DeployPlanSchema.parse({
    ...base,
    target: {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: options.environmentId ?? 3,
      arch: options.arch ?? "amd64",
      redeploy: options.redeploy ?? "updater",
      web,
    },
    dns:
      domain === null
        ? { provider: "none", proxied: false }
        : { ...base.dns, proxied: web.mode === "tunnel" },
    cost: {
      monthly: { amount: 0, currency: "EUR" },
      breakdown: [
        { item: "Your Portainer (you already run it)", monthly: { amount: 0, currency: "EUR" } },
      ],
      pricesIncludeVat: false,
      source: "live",
      asOf: "2026-10-15T00:00:00.000Z",
    },
  });
}

/** A stack as Portainer stores it (values in plain text, as research R7 found). */
export interface FakeStack {
  Id: number;
  Name: string;
  Type: number;
  EndpointId: number;
  Status: number;
  Env: { name: string; value: string }[];
  AutoUpdate?: { Webhook: string; ForcePullImage: boolean; ForceUpdate: boolean };
  GitConfig?: {
    URL: string;
    ReferenceName: string;
    ConfigFilePath: string;
    Authentication?: { Username: string };
  };
  DeploymentStatus: { Status: number; Message?: string; Time: number }[];
  /** The stack file (string stacks); Git stacks hold whatever the branch has. */
  file: string;
  /** Test bookkeeping: who created it (`opscrew` through the API, or `user`). */
  owner: "opscrew" | "user";
}

export interface FakeRegistry {
  Id: number;
  Name: string;
  URL: string;
  Type: number;
  Username?: string;
  /** Environment ids it is granted on, with the user ids allowed there. */
  RegistryAccesses: Record<string, { UserAccessPolicies: Record<string, { RoleId: number }> }>;
}

export interface FakePortainerOptions {
  token: string;
  /** The token's user is an administrator (default) or a limited user. */
  admin?: boolean;
  environmentId?: number;
  /** The environment's type in Portainer (default 1, a Docker host; 4 or 7 an Edge Agent). */
  environmentType?: number;
  architecture?: string;
  version?: string;
  composeVersion?: string;
  /** The Docker Engine of the environment's host (default 28.5.1). */
  dockerVersion?: string;
  stacks?: Omit<FakeStack, "owner">[];
  registries?: FakeRegistry[];
  /** Containers on the environment (administrators see them): project and published ports. */
  containers?: {
    project?: string;
    ports?: (number | { port: number; protocol: "tcp" | "udp" })[];
    running?: boolean;
  }[];
  /** Requests (`METHOD path` prefixes) that fail with HTTP 500 and this message. */
  failures?: Record<string, string>;
}

/** A volume as Portainer lists it; its agents add the Swarm node it is on. */
interface FakeVolume {
  Name: string;
  Labels: Record<string, string>;
  Portainer?: { Agent: { NodeName: string } };
}

/** Everything the fake was sent, for assertions (secrets included: tests only). */
export interface FakePortainer {
  request: PinnedRequest;
  readonly stacks: FakeStack[];
  readonly registries: FakeRegistry[];
  readonly volumes: FakeVolume[];
  /** `METHOD path` of every request, in order. */
  readonly calls: string[];
  /** Every request body as sent (they carry secrets: never print them). */
  readonly bodies: { call: string; body: unknown }[];
  /** Requests that changed something. */
  mutations(): string[];
}

/** A Portainer CE 2.45 with one Docker environment, answering like the real API (research R1–R7). */
export function fakePortainer(options: FakePortainerOptions): FakePortainer {
  const envId = options.environmentId ?? 3;
  const admin = options.admin ?? true;
  const userId = admin ? 1 : 7;
  const stacks: FakeStack[] = (options.stacks ?? []).map((stack) => ({ ...stack, owner: "user" }));
  const registries: FakeRegistry[] = [...(options.registries ?? [])];
  const volumes: FakeVolume[] = [];
  const calls: string[] = [];
  const bodies: { call: string; body: unknown }[] = [];
  let nextId = 100;
  let clock = 1_760_000_000;
  const json = (status: number, body?: unknown) => ({
    status,
    body: body === undefined ? "" : JSON.stringify(body),
  });
  const visible = (stack: FakeStack) => admin || stack.owner === "opscrew";
  const raw = (stack: FakeStack) => {
    const { file: _file, owner: _owner, ...rest } = stack;
    return rest;
  };
  const deploy = (stack: FakeStack, status = 1, message?: string) => {
    stack.Status = status;
    stack.DeploymentStatus.push({
      Status: status,
      ...(message !== undefined ? { Message: message } : {}),
      Time: ++clock,
    });
  };
  const projectVolumes = (stack: FakeStack) => {
    for (const match of stack.file.matchAll(/^ {2}([a-z_]+_data|caddy_config): \{\}$/gm)) {
      const name = `${stack.Name}_${match[1]}`;
      if (!volumes.some((volume) => volume.Name === name)) {
        volumes.push({ Name: name, Labels: { [COMPOSE_PROJECT_LABEL]: stack.Name } });
      }
    }
  };
  const request: PinnedRequest = async (init: PinnedRequestInit) => {
    const call = `${init.method} ${init.path}`;
    calls.push(call);
    const body =
      init.body === undefined ? undefined : (JSON.parse(init.body) as Record<string, unknown>);
    if (body !== undefined) bodies.push({ call, body });
    if (init.path !== "/api/system/status" && init.headers["X-API-Key"] !== options.token) {
      return json(401, { message: "Unauthorized" });
    }
    for (const [prefix, message] of Object.entries(options.failures ?? {})) {
      if (call.startsWith(prefix)) return json(500, { message });
    }
    const url = new URL(`http://portainer${init.path}`);
    const path = url.pathname;
    const id = (index: number) => Number(path.split("/")[index]);
    const stackById = (stackId: number) =>
      stacks.find((stack) => stack.Id === stackId && visible(stack));

    if (init.method === "GET") {
      if (path === "/api/system/status") return json(200, { Version: options.version ?? "2.45.2" });
      if (path === "/api/system/version") {
        return json(200, {
          ServerVersion: options.version ?? "2.45.2",
          ServerEdition: "CE",
          VersionSupport: "LTS",
          Dependencies: {
            ComposeVersion: options.composeVersion ?? "v2.39.1",
            DockerVersion: "28.5.1",
          },
        });
      }
      if (path === "/api/users/me") {
        return json(200, {
          Id: userId,
          Username: admin ? "admin" : "deployer",
          Role: admin ? 1 : 2,
        });
      }
      if (path === "/api/endpoints") {
        return json(200, [
          {
            Id: envId,
            Name: "local",
            Type: options.environmentType ?? 1,
            Status: 1,
            Snapshots: [{ Swarm: false }],
          },
        ]);
      }
      if (path === `/api/endpoints/${envId}/docker/info`) {
        return json(200, {
          Architecture: options.architecture ?? "x86_64",
          OSType: "linux",
          ServerVersion: options.dockerVersion ?? "28.5.1",
          Swarm: { LocalNodeState: "inactive" },
        });
      }
      if (path === "/api/stacks") return json(200, stacks.filter(visible).map(raw));
      if (/^\/api\/stacks\/\d+$/.test(path)) {
        const stack = stackById(id(3));
        return stack === undefined ? json(404, { message: "Not found" }) : json(200, raw(stack));
      }
      if (/^\/api\/stacks\/\d+\/file$/.test(path)) {
        const stack = stackById(id(3));
        return stack === undefined
          ? json(404, { message: "Not found" })
          : json(200, { StackFileContent: stack.file });
      }
      if (path === `/api/endpoints/${envId}/registries`) {
        return json(
          200,
          registries
            .filter(
              (entry) =>
                admin || entry.RegistryAccesses[String(envId)]?.UserAccessPolicies[String(userId)],
            )
            .map(({ Username: _u, RegistryAccesses: _a, ...entry }) => entry),
        );
      }
      if (path === `/api/endpoints/${envId}/docker/volumes`) return json(200, { Volumes: volumes });
      if (path === "/api/registries") {
        return admin
          ? json(
              200,
              registries.map(({ Username: _u, ...entry }) => entry),
            )
          : json(403, { message: "Access denied" });
      }
      if (path === `/api/endpoints/${envId}/docker/containers/json`) {
        return admin
          ? json(
              200,
              (options.containers ?? []).map((container, index) => ({
                Id: `container-${index + 1}`,
                Labels:
                  container.project === undefined
                    ? {}
                    : { [COMPOSE_PROJECT_LABEL]: container.project },
                State: container.running === false ? "exited" : "running",
                Ports: (container.ports ?? []).map((port) =>
                  typeof port === "number"
                    ? { PublicPort: port }
                    : { PublicPort: port.port, Type: port.protocol },
                ),
              })),
            )
          : json(403, { message: "Access denied" });
      }
    }
    if (init.method === "POST" && path === "/api/registries") {
      if (registries.some((item) => item.Name === body?.Name)) {
        return json(409, { message: "Another registry with the same name already exists" });
      }
      // Portainer compares the URL and, with authentication on, the user name (not the password).
      if (
        body?.Authentication === true &&
        registries.some((item) => item.URL === body.URL && item.Username === body.Username)
      ) {
        return json(409, {
          message: "Another registry with the same URL and credentials already exists",
          details: "A registry is already defined for this URL and credentials",
        });
      }
      const entry: FakeRegistry = {
        Id: ++nextId,
        Name: String(body?.Name),
        URL: String(body?.URL),
        Type: Number(body?.Type),
        Username: String(body?.Username),
        RegistryAccesses: {},
      };
      registries.push(entry);
      return json(200, { Id: entry.Id });
    }
    if (init.method === "PUT" && /^\/api\/registries\/\d+$/.test(path)) {
      if (!admin) return json(403, { message: "Access denied" });
      const entry = registries.find((item) => item.Id === id(3));
      if (entry === undefined) return json(404, { message: "Not found" });
      entry.Name = String(body?.Name);
      entry.URL = String(body?.URL);
      entry.Username = String(body?.Username);
      return json(200, { Id: entry.Id });
    }
    if (init.method === "PUT" && /^\/api\/endpoints\/\d+\/registries\/\d+$/.test(path)) {
      const entry = registries.find((item) => item.Id === id(5));
      if (entry === undefined) return json(404, { message: "Not found" });
      entry.RegistryAccesses[String(id(3))] = {
        UserAccessPolicies: (body?.UserAccessPolicies ?? {}) as Record<string, { RoleId: number }>,
      };
      return json(204);
    }
    if (init.method === "POST" && path === "/api/stacks/create/standalone/repository") {
      const stack: FakeStack = {
        Id: ++nextId,
        Name: String(body?.Name).toLowerCase(),
        Type: 2,
        EndpointId: envId,
        Status: 3,
        Env: (body?.Env ?? []) as { name: string; value: string }[],
        AutoUpdate: {
          Webhook: String((body?.AutoUpdate as { Webhook?: string } | undefined)?.Webhook ?? ""),
          ForcePullImage: false,
          ForceUpdate: false,
        },
        GitConfig: {
          URL: String(body?.RepositoryURL),
          ReferenceName: String(body?.RepositoryReferenceName),
          ConfigFilePath: String(body?.ComposeFile),
          ...(body?.RepositoryAuthentication === true
            ? { Authentication: { Username: String(body?.RepositoryUsername) } }
            : {}),
        },
        DeploymentStatus: [],
        file: "name: placeholder\n",
        owner: "opscrew",
      };
      if (stacks.some((other) => other.Name === stack.Name))
        return json(409, { message: "exists" });
      stacks.push(stack);
      deploy(stack);
      return json(200, raw(stack));
    }
    if (init.method === "POST" && path === "/api/stacks/create/standalone/string") {
      const stack: FakeStack = {
        Id: ++nextId,
        Name: String(body?.Name).toLowerCase(),
        Type: 2,
        EndpointId: envId,
        Status: 3,
        Env: (body?.Env ?? []) as { name: string; value: string }[],
        DeploymentStatus: [],
        file: String(body?.StackFileContent),
        owner: "opscrew",
      };
      if (stacks.some((other) => other.Name === stack.Name))
        return json(409, { message: "exists" });
      stacks.push(stack);
      deploy(stack);
      projectVolumes(stack);
      return json(200, raw(stack));
    }
    if (init.method === "POST" && /^\/api\/stacks\/\d+\/git$/.test(path)) {
      const stack = stackById(id(3));
      if (stack === undefined) return json(404, { message: "Not found" });
      stack.Env = (body?.Env ?? []) as { name: string; value: string }[];
      stack.AutoUpdate = {
        Webhook: String((body?.AutoUpdate as { Webhook?: string } | undefined)?.Webhook ?? ""),
        ForcePullImage: false,
        ForceUpdate: false,
      };
      stack.GitConfig = {
        URL: String(body?.RepositoryURL),
        ReferenceName: String(body?.RepositoryReferenceName),
        ConfigFilePath: String(body?.ConfigFilePath),
        ...(body?.RepositoryAuthentication === true
          ? { Authentication: { Username: String(body?.RepositoryUsername) } }
          : {}),
      };
      return json(200, raw(stack));
    }
    if (init.method === "PUT" && /^\/api\/stacks\/\d+\/git\/redeploy$/.test(path)) {
      const stack = stackById(id(3));
      if (stack === undefined) return json(404, { message: "Not found" });
      stack.Env = (body?.Env ?? []) as { name: string; value: string }[];
      deploy(stack);
      return json(200, raw(stack));
    }
    if (init.method === "PUT" && /^\/api\/stacks\/\d+$/.test(path)) {
      const stack = stackById(id(3));
      if (stack === undefined) return json(404, { message: "Not found" });
      stack.Env = (body?.Env ?? []) as { name: string; value: string }[];
      stack.file = String(body?.StackFileContent);
      deploy(stack);
      return json(200, raw(stack));
    }
    if (init.method === "POST" && /^\/api\/stacks\/\d+\/(start|stop)$/.test(path)) {
      const stack = stackById(id(3));
      if (stack === undefined) return json(404, { message: "Not found" });
      if (path.endsWith("/stop")) stack.Status = 2;
      else deploy(stack);
      return json(200, raw(stack));
    }
    if (init.method === "DELETE" && /^\/api\/stacks\/\d+$/.test(path)) {
      const index = stacks.findIndex((stack) => stack.Id === id(3) && visible(stack));
      if (index < 0) return json(404, { message: "Not found" });
      stacks.splice(index, 1);
      return json(204);
    }
    if (init.method === "POST" && /^\/api\/endpoints\/\d+\/docker\/volumes\/create$/.test(path)) {
      const { Name, Labels } = body as unknown as { Name: string; Labels: Record<string, string> };
      volumes.push({ Name, Labels });
      return json(201, { Name, Labels });
    }
    if (init.method === "DELETE" && /^\/api\/endpoints\/\d+\/docker\/volumes\//.test(path)) {
      const name = decodeURIComponent(path.split("/").pop() ?? "");
      const index = volumes.findIndex((volume) => volume.Name === name);
      if (index < 0) return json(404, { message: "No such volume" });
      volumes.splice(index, 1);
      return json(204);
    }
    if (init.method === "DELETE" && /^\/api\/registries\/\d+$/.test(path)) {
      const index = registries.findIndex((entry) => entry.Id === id(3));
      if (index < 0) return json(404, { message: "Not found" });
      registries.splice(index, 1);
      return json(204);
    }
    return json(404, { message: `no route ${call}` });
  };
  return {
    request,
    stacks,
    registries,
    volumes,
    calls,
    bodies,
    mutations: () => calls.filter((call) => !call.startsWith("GET ")),
  };
}

/** A certificate fingerprint and public-key pin made at runtime (never a committed literal). */
export function fakeCertificate(seed = "portainer certificate") {
  const digest = createHash("sha256").update(seed).digest();
  return {
    fingerprint: `SHA256:${(digest.toString("hex").toUpperCase().match(/../g) ?? []).join(":")}`,
    publicKeyPin: `sha256//${createHash("sha256").update(`${seed} key`).digest("base64")}`,
  };
}

/**
 * `show -json` of the Portainer root `plan` renders (its Cloudflare Tunnels and Access), on a later
 * plan with every id known, in the fake zone provision learns (`example.com`): the app's tunnel in
 * web mode `tunnel` and, when Cloudflare redeploys, the webhook's tunnel with its record, the
 * deploy's Access, and the root's `portainer_hostname` and sensitive `portainer_origin` (`origin`).
 * No policy fails.
 */
export function portainerPlanJson(plan: DeployPlan, origin = PORTAINER_URL) {
  const resource = (
    module: string,
    type: string,
    name: string,
    key: string,
    values: Record<string, unknown>,
    sensitive: Record<string, unknown> = {},
  ) => ({
    address: `module.${module}.${type}.${name}${key}`,
    mode: "managed",
    type,
    name,
    values,
    sensitive_values: sensitive,
  });
  const route = (hostname: string | null, service: string) => ({
    hostname,
    path: null as string | null,
    service,
    origin_request: null as { no_tls_verify: true } | null,
  });
  /** OpsCrew's tunnel module at `module.<module>`: the tunnel, its routes and their records. */
  const tunnel = (
    module: string,
    { id, name }: { id: string; name: string },
    routes: ReturnType<typeof route>[],
    hidden: Record<string, unknown> = {},
  ) => ({
    address: `module.${module}`,
    resources: [
      resource(module, "cloudflare_zero_trust_tunnel_cloudflared", "this", "", {
        id,
        name,
        config_src: "cloudflare",
      }),
      resource(
        module,
        "cloudflare_zero_trust_tunnel_cloudflared_config",
        "this",
        "",
        {
          tunnel_id: id,
          config: {
            ingress: [...routes, route(null, "http_status:404")],
            origin_request: null,
          },
        },
        hidden,
      ),
      ...routes.map(({ hostname }) =>
        resource(module, "cloudflare_dns_record", "route", `["${hostname}"]`, {
          name: hostname,
          type: "CNAME",
          content: `${id}.cfargotunnel.com`,
          proxied: true,
        }),
      ),
    ],
  });
  const { target, dns } = plan;
  const { domain } = dns;
  const cloudflare =
    target.provider === "portainer" && dns.provider === "cloudflare" && domain !== undefined;
  // Pull requests' previews and their gate instead of an app (feature 113).
  const previews = plan.environment?.previews?.domain;
  const webhookTunnel = cloudflare && target.redeploy === "cloudflare";
  const webhook = `portainer-${plan.app.name}.example.com`;
  const app = `opscrew-${plan.app.name}`;
  const modules = [
    ...(previews !== undefined && target.provider === "portainer"
      ? [
          tunnel("tunnel", { id: "tunnel-previews", name: app }, [
            route(`gate.${previews}`, "http://caddy:80"),
            route(`*.${previews}`, "http://caddy:80"),
          ]),
        ]
      : []),
    ...(cloudflare && target.web.mode === "tunnel"
      ? [
          tunnel(
            "tunnel",
            { id: "tunnel-app", name: app },
            [domain, ...(dns.www ? [`www.${domain}`] : [])].map((name) =>
              route(name, "http://caddy:80"),
            ),
          ),
        ]
      : []),
    ...(webhookTunnel
      ? [
          tunnel(
            "portainer_tunnel",
            { id: "tunnel-webhook", name: `${app}-portainer` },
            [
              {
                ...route(webhook, origin),
                path: "^/api/stacks/webhooks/",
                origin_request: { no_tls_verify: true },
              },
            ],
            // The service comes from a sensitive variable, so the engine marks it.
            { config: { ingress: [{ origin_request: {}, service: true }, {}] } },
          ),
          {
            address: "module.access",
            resources: [
              resource("access", "cloudflare_zero_trust_access_service_token", "ssh", "[0]", {
                id: "token-deploy",
                name: "OpsCrew deploy (shop)",
              }),
              resource("access", "cloudflare_zero_trust_access_policy", "ssh", "[0]", {
                id: "policy-deploy",
                name: "OpsCrew deploy (shop)",
                decision: "non_identity",
                include: [{ service_token: { token_id: "token-deploy" } }],
              }),
              resource("access", "cloudflare_zero_trust_access_application", "ssh", "[0]", {
                id: "application-deploy",
                type: "self_hosted",
                domain: webhook,
                destinations: [{ type: "public", uri: webhook }],
                policies: [{ id: "policy-deploy", precedence: 1 }],
              }),
            ],
          },
        ]
      : []),
  ];
  return {
    format_version: "1.2",
    planned_values: { root_module: { child_modules: modules } },
    resource_changes: [],
    variables: webhookTunnel
      ? { portainer_hostname: { value: webhook }, portainer_origin: { value: origin } }
      : {},
    configuration: {
      root_module: {
        variables: webhookTunnel ? { portainer_origin: { sensitive: true } } : {},
      },
    },
  };
}
