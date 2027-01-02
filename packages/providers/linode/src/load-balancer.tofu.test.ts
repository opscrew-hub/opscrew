// Feature 126: the real, pinned Linode provider plans OpsCrew's modules on the state of an app that
// runs. Turning the load balancer on and off must never change, replace or delete a server, its
// firewall or its volumes; joining only adds an address. Nothing is applied: each state is the one the provider's own plan
// describes, planned again until the provider finds nothing to do. Its requests get an empty list here.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition } from "./definition";

const TOFU = process.env.OPSCREW_TOFU_BIN ?? findExecutable("tofu");
const NETWORK_ERROR =
  /failed to query available provider packages|dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|TLS handshake|context deadline exceeded|could not connect/i;
const SERVERS = { app: "192.168.140.7", web2: "192.168.141.8" };
const MODULES = { app: "server", web2: "server_web2" } as const;

const { terraform } = definition;
const balancer = terraform.loadBalancerModule;
const assigned = balancer?.assignedNetwork;
if (balancer === undefined || assigned === undefined) throw new Error("no load balancer module");

/** Stands for the certificate's key. */
const KEY = fakeToken("{{hex:64}}", "lb-key");

const block = (name: string, source: string, args: readonly (readonly [string, string])[]) =>
  [
    `module "${name}" {`,
    `  source = "./modules/${source}"`,
    ...args.map(([key, value]) => `  ${key} = ${value}`),
    "}",
  ].join("\n");

/** The root of an app with two web servers, in the private network or not, with a balancer or not. */
function root(options: { joined: boolean; balancer: boolean }): string {
  const servers = Object.entries(MODULES).map(([name, module]) => ({ name, module }));
  return [
    ...["app_name", "location", "server_type", "image", "deploy_ssh_public_key"].map(
      (name) => `variable "${name}" { type = string }`,
    ),
    'variable "backups" { type = bool }',
    ...["ssh_allowed_cidrs", "http_allowed_cidrs"].map(
      (name) => `variable "${name}" { type = list(string) }`,
    ),
    'variable "lb_certificate" { type = string }',
    `variable "lb_certificate_key" {\n  type      = string\n  sensitive = true\n}`,
    ...servers.map(({ name, module }) =>
      block(module, terraform.module.name, [
        ...terraform.moduleArguments({ prefix: "", ...(name === "app" ? {} : { extra: name }) }),
        ...(options.joined ? (assigned?.serverArguments ?? []) : []),
        ...(options.balancer && balancer?.serverFirewallArg !== undefined
          ? [balancer.serverFirewallArg]
          : []),
      ]),
    ),
    ...(options.balancer
      ? [
          block(
            "load_balancer",
            balancer?.name ?? "",
            balancer?.arguments({
              webServerModules: servers.map(({ name, module }) => ({ name, module })),
              policy: "round_robin",
              size: "common",
              healthPath: "/health",
              healthIntervalSeconds: 15,
              domains: ["shop.example.com"],
              certificateName: "shop-lb-origin",
              stateCertificate: {
                certificate: "var.lb_certificate",
                key: "var.lb_certificate_key",
              },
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

/** What Linode answers that no plan says; the address of a server that has no private one is "". */
function answered({ type, address, values }: PlannedResource): Record<string, unknown> {
  const app = address.startsWith("module.server.");
  if (type === "linode_instance") {
    const address = app ? "203.0.113.7" : "203.0.113.8";
    const own = values.private_ip === true ? [SERVERS[app ? "app" : "web2"]] : [];
    return {
      ip_address: address,
      ipv4: [address, ...own],
      ipv6: app ? "2001:db8::7/128" : "2001:db8::8/128",
      private_ip_address: own[0] ?? "",
      status: "running",
      backups: [],
      capabilities: [],
      locks: [],
      shared_ipv4: [],
      specs: [],
    };
  }
  return type === "linode_nodebalancer" ? { ipv4: "203.0.113.20", ipv6: "2001:db8::20" } : {};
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
function stateAfter(planned: Planned, ids: Map<string, string>) {
  const resources: unknown[] = [];
  const visit = ({ address: module, resources: own, child_modules }: PlannedModule) => {
    for (const one of own ?? []) {
      if (one.mode !== "managed") continue;
      const id = ids.get(one.address) ?? `${1000 + ids.size}`;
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
  return {
    version: 4,
    terraform_version: "1.10.0",
    serial: 1,
    lineage: "opscrew",
    outputs: {},
    resources,
  };
}

describe.skipIf(!TOFU)("Linode's load balancer, planned by the pinned provider", () => {
  // The provider tries its token on a list (the types of Linodes) before it plans anything.
  const api = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ data: [], page: 1, pages: 1, results: 0 }));
  });
  let dir = "";
  let endpoint = "";
  beforeAll(async () => {
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    endpoint = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    dir = await mkdtemp(join(tmpdir(), "opscrew-linode-lb-"));
    for (const { name, files } of [terraform.module, balancer]) {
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
      location: "eu-central",
      server_type: "g6-standard-1",
      image: "linode/ubuntu24.04",
      backups: false,
      deploy_ssh_public_key: "ssh-ed25519 AAAA shop",
      ssh_allowed_cidrs: ["0.0.0.0/0", "::/0"],
      http_allowed_cidrs: ["173.245.48.0/20", "2400:cb00::/32"],
      lb_certificate: "certificate",
      lb_certificate_key: KEY,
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
        // Never the developer's own Linode account.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("LINODE_")),
        ),
        CHECKPOINT_DISABLE: "1",
        LINODE_TOKEN: fakeToken("{{hex:64}}", "lb-token"),
        LINODE_URL: endpoint,
        LINODE_CONFIG: join(dir, "none"),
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

    // Joining adds the private address in place, and nothing else.
    const joining = await plan(servers, root({ joined: true, balancer: false }));
    expect(changes(joining)).toEqual({
      "module.server.linode_instance.this": "update",
      "module.server_web2.linode_instance.this": "update",
    });
    for (const { address, change } of joining.resource_changes ?? []) {
      if (!address.endsWith("linode_instance.this")) continue;
      const { before, after } = change;
      const different = Object.keys(after ?? {}).filter(
        (key) => JSON.stringify(after?.[key]) !== JSON.stringify(before?.[key]),
      );
      expect(different).toEqual(["private_ip"]);
    }
    const joined = await settled(
      root({ joined: true, balancer: false }),
      ids,
      stateAfter(joining, ids),
    );

    const turnedOn = await plan(joined, root({ joined: true, balancer: true }));
    const on = changes(turnedOn);
    // The servers' own firewalls let the balancer in; the rest is new.
    expect(on).toEqual({
      "module.server.linode_firewall.this": "update",
      "module.server_web2.linode_firewall.this": "update",
      "module.load_balancer.linode_nodebalancer.this": "create",
      "module.load_balancer.linode_firewall.this": "create",
      "module.load_balancer.linode_nodebalancer_config.https": "create",
      'module.load_balancer.linode_nodebalancer_node.web["app"]': "create",
      'module.load_balancer.linode_nodebalancer_node.web["web2"]': "create",
    });
    const planned = (address: string) =>
      turnedOn.resource_changes?.find((one) => one.address === address)?.change.after;
    expect(planned('module.load_balancer.linode_nodebalancer_node.web["web2"]')).toMatchObject({
      address: `${SERVERS.web2}:18090`,
      mode: "accept",
    });
    expect(planned("module.load_balancer.linode_nodebalancer_config.https")).toMatchObject({
      port: 443,
      protocol: "https",
      check: "http",
      check_passive: false,
      check_attempts: 3,
    });

    const all = await settled(
      root({ joined: true, balancer: true }),
      ids,
      stateAfter(turnedOn, ids),
    );
    // Off: only the load balancer goes. The servers keep their private address.
    const off = changes(await plan(all, root({ joined: true, balancer: false })));
    for (const [address, action] of Object.entries(off)) {
      if (address.startsWith("module.load_balancer.")) expect(action, address).toBe("delete");
      else expect(`${address} ${action}`).toMatch(/linode_firewall\.this update$/);
    }
    expect(Object.keys(off)).toContain("module.load_balancer.linode_nodebalancer.this");
  }, 180_000);

  it("changes nothing on a computer without the certificate's key", async (test) => {
    await writeFile(
      join(dir, "main.tf"),
      root({ joined: true, balancer: true }).replace("= var.lb_certificate_key", "= null"),
    );
    const init = await tofu("init", "-input=false");
    if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) {
      test.skip("tofu could not download the provider");
    }
    const planned = await tofu("plan", "-input=false", "-refresh=false");
    expect(planned.exitCode).not.toBe(0);
    expect((planned.stdout + planned.stderr).replaceAll(/[\s│]+/g, " ")).toContain(
      "This computer doesn't have the load balancer's origin certificate with its key",
    );
    expect(planned.stdout + planned.stderr).not.toContain(KEY);
  }, 180_000);
});
