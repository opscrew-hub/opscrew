// Feature 126: the real, pinned Scaleway provider plans OpsCrew's modules on the state of an app that
// runs. Turning the load balancer on and off must never change, replace or delete a server, its
// firewall or its addresses. Nothing is applied: each state is the one the provider's own plan
// describes, planned again until the provider finds nothing to do. Any request it makes is refused.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition } from "./definition";

const TOFU = process.env.OPSCREW_TOFU_BIN ?? findExecutable("tofu");
const NETWORK_ERROR =
  /failed to query available provider packages|dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|TLS handshake|context deadline exceeded|could not connect/i;
const ZONE = "fr-par-1";
const CERTIFICATE = "00000000-0000-4000-8000-0000000000ce";
const SERVERS = { app: "10.126.1.10", web2: "10.126.1.11" };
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
    module: MODULES[name as keyof typeof SERVERS],
    privateIp,
  }));
  return [
    ...["app_name", "location", "server_type", "image", "deploy_ssh_public_key"].map(
      (name) => `variable "${name}" { type = string }`,
    ),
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
              size: "LB-S",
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
}
interface PlannedModule {
  address?: string;
  resources?: PlannedResource[];
  child_modules?: PlannedModule[];
}
interface Planned {
  planned_values: { root_module: PlannedModule };
  resource_changes?: { address: string; change: { actions: string[] } }[];
}

/** What Scaleway answers that no plan says, and that the provider asks for again while it is missing. */
const ANSWERED: Record<string, Record<string, unknown>> = {
  scaleway_instance_server: { user_data: { "cloud-init": "{}" } },
  scaleway_ipam_ip: { resource: [], reverses: [] },
};

/** The state after `planned`, with an id for what the provider would have created. */
function stateAfter(planned: Planned, ids: Map<string, string>) {
  const resources: unknown[] = [];
  const visit = ({ address: module, resources: own, child_modules }: PlannedModule) => {
    for (const one of own ?? []) {
      if (one.mode !== "managed") continue;
      const id =
        ids.get(one.address) ?? `00000000-0000-4000-8000-${`${ids.size}`.padStart(12, "0")}`;
      ids.set(one.address, id);
      const place = /^scaleway_(?:vpc|ipam)/.test(one.type) ? ZONE.slice(0, -2) : ZONE;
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
              ...ANSWERED[one.type],
              ...one.values,
              id: one.values.id ?? `${place}/${id}`,
            },
          },
        ],
      });
    }
    for (const child of child_modules ?? []) visit(child);
  };
  visit(planned.planned_values.root_module);
  return {
    version: 4,
    terraform_version: "1.10.0",
    serial: 1,
    lineage: "opscrew",
    outputs: {},
    resources,
  };
}

describe.skipIf(!TOFU)("Scaleway's load balancer, planned by the pinned provider", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "opscrew-scw-lb-"));
    for (const { name, files } of [terraform.module, balancer, network]) {
      for (const [file, content] of Object.entries(files)) {
        const path = join(dir, "modules", name, file);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content);
      }
    }
    // The renderer adds the first boot's settings; what they say doesn't matter here.
    await writeFile(join(dir, "modules", terraform.module.name, "cloud-init.yaml.tftpl"), "{}");
    const values = {
      app_name: "shop",
      location: ZONE,
      server_type: "DEV1-S",
      image: "ubuntu_noble",
      deploy_ssh_public_key: "ssh-ed25519 AAAA shop",
      ssh_allowed_cidrs: ["0.0.0.0/0", "::/0"],
      http_allowed_cidrs: ["173.245.48.0/20", "2400:cb00::/32"],
    };
    await writeFile(join(dir, "terraform.tfvars.json"), JSON.stringify(values));
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  const tofu = (...args: string[]) =>
    new NodeCommandRunner().run(TOFU as string, [...args, "-no-color"], {
      cwd: dir,
      env: {
        // Never the developer's own Scaleway account.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("SCW_")),
        ),
        CHECKPOINT_DISABLE: "1",
        SCW_CONFIG_PATH: join(dir, "none.yaml"),
        SCW_API_URL: "http://127.0.0.1:9",
        SCW_ACCESS_KEY: `SCW${"X".repeat(17)}`,
        SCW_SECRET_KEY: "00000000-0000-4000-8000-000000000000",
        SCW_DEFAULT_PROJECT_ID: "00000000-0000-4000-8000-000000000001",
        SCW_DEFAULT_ORGANIZATION_ID: "00000000-0000-4000-8000-000000000001",
      },
    });

  async function plan(state: object | undefined, content: string): Promise<Planned> {
    await writeFile(join(dir, "main.tf"), content);
    await rm(join(dir, "terraform.tfstate"), { force: true });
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
  async function settled(content: string, ids: Map<string, string>, from?: object) {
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

    const turnedOn = await plan(servers, root({ joined: true, balancer: true }));
    const on = changes(turnedOn);
    expect(Object.keys(on)).toEqual(
      expect.arrayContaining([
        "module.load_balancer.scaleway_lb.this",
        'module.private_network.scaleway_instance_private_nic.servers["app"]',
        'module.private_network.scaleway_instance_private_nic.servers["web2"]',
      ]),
    );
    for (const [address, action] of Object.entries(on)) {
      expect(action, address).toBe("create");
      expect(address).not.toMatch(/^module\.server/);
    }

    const all = await settled(
      root({ joined: true, balancer: true }),
      ids,
      stateAfter(turnedOn, ids),
    );
    // Off: only the load balancer goes. The servers stay in their network.
    const off = changes(await plan(all, root({ joined: true, balancer: false })));
    expect(Object.keys(off)).toContain("module.load_balancer.scaleway_lb.this");
    for (const [address, action] of Object.entries(off)) {
      expect(action, address).toBe("delete");
      expect(address).toMatch(/^module\.load_balancer\./);
    }
  }, 180_000);
});
