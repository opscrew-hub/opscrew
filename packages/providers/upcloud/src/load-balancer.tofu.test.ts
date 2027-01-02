// Feature 126: the real, pinned UpCloud provider plans OpsCrew's modules on the state of an app that
// runs. Turning the load balancer on and off must never change, replace or delete a server; joining
// only adds an interface. Nothing is applied: each state is the one the provider's own plan
// describes, planned again until the provider finds nothing to do. A plan asks for the account, the
// plans, the zones and the servers it changes, which are answered here.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition } from "./definition";
import { STATIC_PLANS, UPCLOUD_ZONES } from "./static-prices";

const TOFU = process.env.OPSCREW_TOFU_BIN ?? findExecutable("tofu");
const NETWORK_ERROR =
  /failed to query available provider packages|dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|TLS handshake|context deadline exceeded|could not connect/i;
const SERVERS = { app: "10.126.1.200", web2: "10.126.1.201" };
const CERTIFICATE = "0b1b2c3d-1111-4222-8333-444444444444";
const MODULES = { app: "server", web2: "server_web2" } as const;

const { terraform } = definition;
const balancer = terraform.loadBalancerModule;
const network = balancer?.network;
if (balancer === undefined || network === undefined) throw new Error("no load balancer module");

const block = (name: string, source: string, args: readonly (readonly [string, string])[]) =>
  [
    `module "${name}" {`,
    `  source = "./modules/${source}"`,
    ...args.map(([key, value]) => `  ${key} = ${value}`),
    "}",
  ].join("\n");

/** The root of an app with two web servers, in the private network or not, with a balancer or not. */
function root(options: { joined: boolean; balancer: boolean }): string {
  const servers = Object.entries(SERVERS).map(([name, privateIp]) => ({
    name,
    module: MODULES[name as keyof typeof MODULES],
    privateIp,
  }));
  return [
    ...["app_name", "location", "server_type", "image", "deploy_ssh_public_key"].map(
      (name) => `variable "${name}" { type = string }`,
    ),
    'variable "backups" { type = bool }',
    ...["ssh_allowed_cidrs", "http_allowed_cidrs"].map(
      (name) => `variable "${name}" { type = list(string) }`,
    ),
    ...servers.map(({ name, module, privateIp }) =>
      block(module, terraform.module.name, [
        ...terraform.moduleArguments({ prefix: "", ...(name === "app" ? {} : { extra: name }) }),
        ...(options.joined ? (network?.serverArguments?.({ privateIp }) ?? []) : []),
        ...(options.balancer && balancer?.serverFirewallArg !== undefined
          ? [balancer.serverFirewallArg]
          : []),
      ]),
    ),
    ...(options.joined
      ? [
          block(
            "private_network",
            network?.name ?? "",
            network?.arguments({ servers, location: "var.location" }) ?? [],
          ),
          'output "private_interfaces" {',
          "  value = {",
          ...servers.map(({ name, module }) => `    ${name} = ${network?.macAddress?.(module)}`),
          "  }",
          "}",
        ]
      : []),
    ...(options.balancer
      ? [
          block(
            "load_balancer",
            balancer?.name ?? "",
            balancer?.arguments({
              webServerModules: servers.map(({ name, module }) => ({ name, module })),
              policy: "round_robin",
              size: "production-small",
              healthPath: "/health",
              healthIntervalSeconds: 15,
              domains: ["shop.example.com"],
              certificateName: "shop-lb-origin",
              certificateId: CERTIFICATE,
              serverPrivateIps: SERVERS,
              targetPort: 18090,
            }) ?? [],
          ),
        ]
      : []),
    "",
  ].join("\n");
}

interface PlannedResource {
  address: string;
  mode: string;
  type: string;
  name: string;
  index?: string | number;
  provider_name: string;
  schema_version: number;
  values: Record<string, unknown>;
  sensitive_values: Record<string, unknown>;
}
interface PlannedModule {
  address?: string;
  resources?: PlannedResource[];
  child_modules?: PlannedModule[];
}
interface Change {
  actions: string[];
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}
interface Planned {
  planned_values: { root_module: PlannedModule };
  resource_changes?: { address: string; change: Change }[];
}

interface Interface {
  index: number;
  type: string;
  ip_address?: string;
  mac_address?: string;
  network?: string;
}
/** UpCloud's answer about a server that has `interfaces`. */
const details = (uuid: string, interfaces: Interface[]) => ({
  server: {
    uuid,
    state: "started",
    tags: { tag: [] },
    networking: {
      interfaces: {
        interface: interfaces.map((one) => ({
          index: one.index,
          type: one.type,
          mac: one.mac_address,
          network: one.network ?? "",
          ip_addresses: {
            ip_address: [{ family: "IPv4", floating: "no", address: one.ip_address }],
          },
          source_ip_filtering: "yes",
          bootable: "no",
        })),
      },
    },
  },
});

/** What UpCloud answers that no plan says. */
function answered({ type, address, values }: PlannedResource): Record<string, unknown> {
  const host = address.startsWith("module.server.") ? 7 : 8;
  if (type === "upcloud_server") {
    const interfaces = values.network_interface as Interface[];
    const [template] = values.template as Record<string, unknown>[];
    return {
      boot_order: "disk",
      cpu: 2,
      mem: 4096,
      nic_model: "virtio",
      timezone: "UTC",
      video_model: "vga",
      tags: [],
      template: [
        {
          ...template,
          id: `01000000-0000-4000-8000-00000000000${host}`,
          title: "shop-disk",
          address: "virtio",
          address_position: "0",
          encrypt: false,
        },
      ],
      network_interface: interfaces.map((one, index) => ({
        ...one,
        ip_address_floating: false,
        mac_address: `aa:bb:cc:dd:0${index}:0${host}`,
        ...(one.type === "public" ? { ip_address: `203.0.113.${host}` } : {}),
        ...(one.type === "utility" ? { ip_address: `10.1.0.${host}` } : {}),
      })),
    };
  }
  return type === "upcloud_floating_ip_address" ? { ip_address: "203.0.113.20" } : {};
}

interface State {
  resources: {
    type: string;
    instances: {
      schema_version: number;
      attributes: Record<string, unknown>;
      sensitive_attributes: unknown[][];
    }[];
  }[];
}

/**
 * The paths of the secret values, as OpenTofu records them in the state; without them it plans an
 * update that changes nothing.
 */
function secretPaths(marks: unknown, path: unknown[] = []): unknown[][] {
  if (marks === true) return [path];
  if (Array.isArray(marks)) {
    return marks.flatMap((one, value) =>
      secretPaths(one, [...path, { type: "index", value: { value, type: "number" } }]),
    );
  }
  if (typeof marks !== "object" || marks === null) return [];
  return Object.entries(marks).flatMap(([value, one]) =>
    secretPaths(one, [...path, { type: "get_attr", value }]),
  );
}

/** The state after `planned`, with an id for what the provider would have created. */
function stateAfter(planned: Planned, ids: Map<string, string>): State {
  const resources: (State["resources"][number] & Record<string, unknown>)[] = [];
  const visit = ({ address: module, resources: own, child_modules }: PlannedModule) => {
    for (const one of own ?? []) {
      if (one.mode !== "managed") continue;
      const id = ids.get(one.address) ?? `0a1b2c3d-1111-4222-8333-${1000 + ids.size}00000000`;
      ids.set(one.address, id);
      resources.push({
        ...(module === undefined ? {} : { module }),
        mode: one.mode,
        type: one.type,
        name: one.name,
        provider: `provider["${one.provider_name}"]`,
        instances: [
          {
            ...(one.index === undefined ? {} : { index_key: one.index }),
            schema_version: one.schema_version,
            attributes: {
              ...one.values,
              ...answered(one),
              id: one.values.id ?? id,
            },
            sensitive_attributes: secretPaths(one.sensitive_values),
          },
        ],
      });
    }
    for (const child of child_modules ?? []) visit(child);
  };
  visit(planned.planned_values.root_module);
  const head = { version: 4, terraform_version: "1.10.0", serial: 1, lineage: "opscrew" };
  return { ...head, outputs: {}, resources } as State;
}

describe.skipIf(!TOFU)("UpCloud's load balancer, planned by the pinned provider", () => {
  /** Each server's interfaces in the state that is planned on. */
  let there: Record<string, unknown> = {};
  const answers: Record<string, unknown> = {
    "/1.3/account": { account: { credits: 1000, username: "shop", resource_limits: {} } },
    "/1.3/plan": {
      plans: {
        plan: STATIC_PLANS.map(({ id, vcpus, memoryGb, diskGb, tier }) => ({
          name: id,
          core_number: vcpus,
          memory_amount: memoryGb * 1024,
          storage_size: diskGb,
          storage_tier: tier,
          public_traffic_out: 0,
        })),
      },
    },
    "/1.3/zone": { zones: { zone: UPCLOUD_ZONES.map((id) => ({ id, public: "yes" })) } },
  };
  const api = createServer((request, response) => {
    const answer =
      request.method === "GET" ? { ...answers, ...there }[request.url ?? ""] : undefined;
    response.statusCode = answer === undefined ? 404 : 200;
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(answer ?? { error: { error_code: "NOT_FOUND", error_message: "none" } }),
    );
  });
  let dir = "";
  let endpoint = "";
  beforeAll(async () => {
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    endpoint = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), "opscrew-upcloud-lb-"));
    for (const { name, files } of [terraform.module, balancer, network]) {
      for (const [file, content] of Object.entries(files)) {
        const path = join(dir, "modules", name, file);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
      }
    }
    // The renderer adds the first boot's settings; what they say doesn't matter here.
    for (const file of ["cloud-init.yaml.tftpl", "server-firewall.sh.tftpl"]) {
      await writeFile(join(dir, "modules", terraform.module.name, file), "{}");
    }
    const values = {
      app_name: "shop",
      location: "de-fra1",
      server_type: "PREMIUM-2xCPU-4GB",
      image: "Ubuntu 24.04",
      backups: false,
      deploy_ssh_public_key: "ssh-ed25519 AAAA shop",
      ssh_allowed_cidrs: ["0.0.0.0/0", "::/0"],
      http_allowed_cidrs: ["173.245.48.0/20", "2400:cb00::/32"],
    };
    await writeFile(join(dir, "terraform.tfvars.json"), JSON.stringify(values));
  });
  afterAll(async () => {
    await new Promise((done) => api.close(done));
    await rm(dir, { recursive: true, force: true });
  });

  const tofu = (...args: string[]) =>
    new NodeCommandRunner().run(TOFU as string, [...args, "-no-color"], {
      cwd: dir,
      env: {
        // Never the developer's own UpCloud account.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("UPCLOUD_")),
        ),
        CHECKPOINT_DISABLE: "1",
        UPCLOUD_TOKEN: fakeToken("{{hex:32}}", "lb-token"),
        UPCLOUD_DEBUG_API_BASE_URL: endpoint,
      },
    });

  async function plan(state: State | undefined, content: string): Promise<Planned> {
    await writeFile(join(dir, "main.tf"), content);
    await rm(join(dir, "terraform.tfstate"), { force: true });
    there = {};
    for (const { type, instances } of state?.resources ?? []) {
      const { id, network_interface: interfaces } = instances[0]?.attributes ?? {};
      if (type !== "upcloud_server") continue;
      there[`/1.3/server/${id}`] = details(String(id), interfaces as Interface[]);
    }
    if (state !== undefined) {
      await writeFile(join(dir, "terraform.tfstate"), JSON.stringify(state));
    }
    const init = await tofu("init", "-input=false");
    expect(init.exitCode, init.stdout + init.stderr).toBe(0);
    const planned = await tofu("plan", "-input=false", "-refresh=false", "-out=plan.bin");
    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);
    return JSON.parse((await tofu("show", "-json", "plan.bin")).stdout) as Planned;
  }

  /** What a plan does, by address. */
  const changes = ({ resource_changes }: Planned) =>
    Object.fromEntries(
      (resource_changes ?? [])
        .filter(({ change }) => !["no-op", "read"].includes(change.actions.join()))
        .map(({ address, change }) => [address, change.actions.join()]),
    );

  /** The state in which the provider finds nothing to do for `content`. */
  async function settled(content: string, ids: Map<string, string>, from?: State) {
    let state = from;
    let left: unknown;
    for (let round = 0; round < 6; round += 1) {
      const planned = await plan(state, content);
      if (state !== undefined && Object.keys(changes(planned)).length === 0) return state;
      state = stateAfter(planned, ids);
      left = planned.resource_changes?.filter(({ address }) => address in changes(planned));
    }
    throw new Error(`The provider still finds something to do: ${JSON.stringify(left)}`);
  }

  it("leaves running servers alone when it is turned on, and when it is turned off", async (test) => {
    await writeFile(join(dir, "main.tf"), root({ joined: true, balancer: true }));
    const init = await tofu("init", "-input=false");
    if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) {
      test.skip("tofu could not download the provider");
    }
    const ids = new Map<string, string>();
    const servers = await settled(root({ joined: false, balancer: false }), ids);

    // Joining adds a third interface in place, and nothing else.
    const joining = await plan(servers, root({ joined: true, balancer: false }));
    expect(changes(joining)).toEqual({
      "module.private_network.upcloud_network.this": "create",
      "module.server.upcloud_server.this": "update",
      "module.server_web2.upcloud_server.this": "update",
    });
    for (const { address, change } of joining.resource_changes ?? []) {
      if (!address.endsWith("upcloud_server.this")) continue;
      const { before, after } = change;
      const different = Object.keys(after ?? {}).filter(
        (key) => JSON.stringify(after?.[key]) !== JSON.stringify(before?.[key]),
      );
      expect(different, address).toEqual(["network_interface"]);
      const [publicOne, utility, mine, ...more] = (after?.network_interface ?? []) as object[];
      expect([publicOne, utility]).toEqual(before?.network_interface);
      expect(mine).toMatchObject({
        index: 3,
        type: "private",
        ip_address: address.startsWith("module.server.") ? SERVERS.app : SERVERS.web2,
      });
      expect(more).toEqual([]);
    }
    const joined = await settled(
      root({ joined: true, balancer: false }),
      ids,
      stateAfter(joining, ids),
    );

    // The servers' own firewalls let the balancer in by a host plan: here only new things.
    const turnedOn = await plan(joined, root({ joined: true, balancer: true }));
    expect(new Set(Object.values(changes(turnedOn)))).toEqual(new Set(["create"]));
    expect(Object.keys(changes(turnedOn)).every((one) => one.startsWith("module.load_"))).toBe(
      true,
    );
    const planned = (address: string) =>
      turnedOn.resource_changes?.find((one) => one.address.startsWith(address))?.change.after;
    expect(
      planned('module.load_balancer.upcloud_loadbalancer_static_backend_member.web["web2"]'),
    ).toMatchObject({ name: "web2", ip: SERVERS.web2, port: 18090 });
    // Only Cloudflare's networks get to the servers; everyone else meets a backend without one.
    expect(planned("module.load_balancer.upcloud_loadbalancer_frontend.https")).toMatchObject({
      port: 443,
      default_backend_name: "closed",
    });
    expect(
      planned("module.load_balancer.upcloud_loadbalancer_frontend_rule.allowed"),
    ).toMatchObject({
      matching_condition: "or",
      matchers: [{ src_ip: [{ value: "173.245.48.0/20" }] }],
      actions: [{ use_backend: [{ backend_name: "web" }], tcp_reject: [] }],
    });

    const on = root({ joined: true, balancer: true });
    const all = await settled(on, ids, stateAfter(turnedOn, ids));
    // Other networks: the new rule stands before the old one goes.
    const probed = await plan(
      all,
      on.replace(
        /(source = "\.\/modules\/upcloud-load-balancer"[\s\S]*?allowed_cidrs = )var\.http_allowed_cidrs/,
        '$1["173.245.48.0/20", "203.0.113.9/32"]',
      ),
    );
    expect(changes(probed)).toEqual({
      "module.load_balancer.upcloud_loadbalancer_frontend_rule.allowed": "create,delete",
    });

    // Off: only the load balancer goes. The servers stay in their network.
    const off = changes(await plan(all, root({ joined: true, balancer: false })));
    expect(new Set(Object.values(off))).toEqual(new Set(["delete"]));
    expect(Object.keys(off).every((one) => one.startsWith("module.load_"))).toBe(true);
    expect(Object.keys(off)).toContain("module.load_balancer.upcloud_loadbalancer.this");
  }, 180_000);

  it("refuses a load balancer that nobody, or too many networks, could reach", async (test) => {
    for (const networks of [[], Array.from({ length: 41 }, (_, one) => `198.51.100.${one}/32`)]) {
      await writeFile(
        join(dir, "main.tf"),
        root({ joined: true, balancer: true }).replaceAll(
          "= var.http_allowed_cidrs",
          `= ${JSON.stringify(networks)}`,
        ),
      );
      const init = await tofu("init", "-input=false");
      if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) {
        test.skip("tofu could not download the provider");
      }
      await rm(join(dir, "terraform.tfstate"), { force: true });
      const planned = await tofu("plan", "-input=false", "-refresh=false");
      expect(planned.exitCode).not.toBe(0);
      expect((planned.stdout + planned.stderr).replaceAll(/[\s│]+/g, " ")).toContain(
        `needs 1 to 40 IPv4 networks that may reach it, and the plan has ${networks.length}`,
      );
    }
  }, 180_000);
});
