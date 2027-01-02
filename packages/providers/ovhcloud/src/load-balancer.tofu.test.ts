// Feature 126: the real, pinned OVHcloud provider plans OpsCrew's modules on the state of an app
// that runs. Turning the load balancer on and off must never delete or replace a server, its network
// or its address. The two states in __fixtures__ are that provider's own, recorded (2027-01-02) by
// applying these same roots to a local stand-in that kept what it was asked for; the reads of a plan
// are answered here the same way.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { findExecutable, NodeCommandRunner } from "@opscrew/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { definition } from "./definition";

const TOFU = process.env.OPSCREW_TOFU_BIN ?? findExecutable("tofu");
const NETWORK_ERROR =
  /failed to query available provider packages|dial tcp|no such host|i\/o timeout|connection (?:refused|reset)|TLS handshake|context deadline exceeded|could not connect/i;
const PROJECT = "0123456789abcdef0123456789abcdef";
const CERTIFICATE = "00000000-0000-4000-8000-0000000000ce";
const SERVERS = { app: "10.126.1.10", web2: "10.126.1.11" };

/** The reads a plan makes of OVHcloud's API v2; anything else answers 404. */
const READS: Record<string, unknown> = {
  "reference/instance/flavor": [{ id: "flavor-1", name: "d2-4" }],
  "reference/instance/image": [{ id: "image-1", name: "Ubuntu 24.04", status: "ACTIVE" }],
  [`keyManager/container/${CERTIFICATE}`]: {
    id: CERTIFICATE,
    resourceStatus: "READY",
    currentState: {
      name: "shop-lb-origin",
      containerRef: "https://key-manager.example/v1/containers/1",
      status: "ACTIVE",
      type: "CERTIFICATE",
    },
  },
};

function fakeApi(): Server {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    const answer = pathname.endsWith("/auth/time")
      ? Math.floor(Date.now() / 1000)
      : pathname.endsWith("/auth/details")
        ? {}
        : READS[pathname.split(`/publicCloud/project/${PROJECT}/`)[1] ?? ""];
    response.writeHead(request.method === "GET" && answer !== undefined ? 200 : 404, {
      "Content-Type": "application/json",
    });
    response.end(JSON.stringify(answer ?? { message: `no ${pathname}` }));
  });
}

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
  const moduleOf = { app: "server", web2: "server_web2" };
  const servers = Object.entries(SERVERS).map(([name, privateIp]) => ({
    name,
    module: moduleOf[name as keyof typeof SERVERS],
    privateIp,
  }));
  return [
    ...["app_name", "location", "server_type", "image", "deploy_ssh_public_key"].map(
      (name) => `variable "${name}" { type = string }`,
    ),
    'variable "ovhcloud_project_id" { type = string }',
    ...["ssh_allowed_cidrs", "http_allowed_cidrs"].map(
      (name) => `variable "${name}" { type = list(string) }`,
    ),
    ...(terraform.extraShared?.resources ?? []),
    ...servers.map(({ name, module, privateIp }) =>
      block(module, terraform.module.name, [
        ...terraform
          .moduleArguments({ prefix: "", ...(name === "app" ? {} : { extra: name }) })
          .filter(([key]) => key !== "http_allowed_cidrs"),
        ["http_allowed_cidrs", "var.http_allowed_cidrs"],
        ["ssh_key_id", terraform.extraShared?.sshKeyId ?? "null"],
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
              size: "SMALL",
              healthPath: "/health",
              healthIntervalSeconds: 15,
              domains: ["shop.example.com"],
              certificateName: "shop-lb-origin",
              certificateId: CERTIFICATE,
              serverPrivateIps: SERVERS,
              targetPort: 18090,
            }) ?? [],
          ),
          'output "load_balancer_ipv4" { value = module.load_balancer.load_balancer_ipv4 }',
        ]
      : []),
    'output "server_ipv4" { value = module.server.ipv4_address }',
    "",
  ].join("\n");
}

describe.skipIf(!TOFU)("OVHcloud's load balancer, planned by the pinned provider", () => {
  const api = fakeApi();
  let dir = "";
  let endpoint = "";

  beforeAll(async () => {
    await new Promise<void>((done) => api.listen(0, "127.0.0.1", done));
    endpoint = `http://127.0.0.1:${(api.address() as AddressInfo).port}/1.0`;
    dir = await mkdtemp(join(tmpdir(), "opscrew-ovh-lb-"));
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
      location: "GRA11",
      server_type: "d2-4",
      image: "Ubuntu 24.04",
      deploy_ssh_public_key: "ssh-ed25519 AAAA shop",
      ovhcloud_project_id: PROJECT,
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
        // Never the developer's own OVHcloud account.
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.startsWith("OVH_")),
        ),
        CHECKPOINT_DISABLE: "1",
        OVH_ENDPOINT: endpoint,
        OVH_APPLICATION_KEY: "none",
        OVH_APPLICATION_SECRET: "none",
        OVH_CONSUMER_KEY: "none",
      },
    });

  /** What the plan of `content` does on the recorded `state`, by address; undefined offline. */
  async function plan(state: string, content: string) {
    await writeFile(join(dir, "main.tf"), content);
    await copyFile(
      new URL(`./__fixtures__/${state}.state.json`, import.meta.url),
      join(dir, "terraform.tfstate"),
    );
    const init = await tofu("init", "-input=false");
    if (init.exitCode !== 0 && NETWORK_ERROR.test(init.stdout + init.stderr)) return undefined;
    expect(init.exitCode, init.stdout + init.stderr).toBe(0);
    const planned = await tofu("plan", "-input=false", "-refresh=false", "-out=plan.bin");
    expect(planned.exitCode, planned.stdout + planned.stderr).toBe(0);
    const { resource_changes } = JSON.parse((await tofu("show", "-json", "plan.bin")).stdout) as {
      resource_changes: { address: string; change: { actions: string[] } }[];
    };
    return Object.fromEntries(
      resource_changes
        .filter(({ change }) => !["no-op", "read"].includes(change.actions.join()))
        .map(({ address, change }) => [address, change.actions.join()]),
    );
  }

  it("leaves running servers in place when it is turned on, and when it is turned off", async (test) => {
    // The recorded states are those of these roots: nothing to do.
    const before = await plan("servers", root({ joined: false, balancer: false }));
    if (before === undefined) test.skip("tofu could not download the provider");
    expect(before).toEqual({});
    expect(await plan("load-balancer", root({ joined: true, balancer: true }))).toEqual({});

    // On: each server gets one more interface and one more firewall rule, in place.
    const on = (await plan("servers", root({ joined: true, balancer: true }))) ?? {};
    const inPlace = ["server", "server_web2"].flatMap((module) => [
      `module.${module}.ovh_cloud_instance.this`,
      `module.${module}.ovh_cloud_security_group.this`,
    ]);
    for (const [address, action] of Object.entries(on)) {
      expect(action, address).toBe(inPlace.includes(address) ? "update" : "create");
    }
    expect(Object.keys(on)).toEqual(expect.arrayContaining(inPlace));

    // Off: the balancer goes, with the network of its own. The servers stay in theirs.
    const off = (await plan("load-balancer", root({ joined: true, balancer: false }))) ?? {};
    for (const [address, action] of Object.entries(off)) {
      expect(action, address).toBe(
        address.startsWith("module.load_balancer.") ? "delete" : "update",
      );
    }
    expect(Object.keys(off).filter((address) => address.startsWith("module.private_"))).toEqual([]);
  }, 180_000);
});
