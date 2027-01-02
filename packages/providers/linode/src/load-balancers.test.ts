import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { LinodeClient } from "./client";
import { definition } from "./definition";
import { linodeLoadBalancerApi } from "./load-balancers";

// The answers below have the form of Linode's API v4 (linodego's NodeBalancerConfig,
// NodeBalancerNode, Instance and InstanceConfig).

/** An API of lists and objects by path; anything else isn't found. */
function api(answers: Record<string, unknown>) {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    expect(init?.method ?? "GET").toBe("GET");
    const answer = answers[pathname.replace("/v4", "")];
    if (answer === undefined) {
      return Response.json({ errors: [{ reason: "Not found" }] }, { status: 404 });
    }
    return Response.json(Array.isArray(answer) ? { data: answer, page: 1, pages: 1 } : answer);
  };
  return linodeLoadBalancerApi(new LinodeClient({ token: fakeToken("{{hex:64}}", "lb"), fetch }));
}

const node = (address: string, status: string) => ({ id: 1, address, status, mode: "accept" });

describe("linodeLoadBalancerApi", () => {
  it("says of each server what its last check said", async () => {
    const nodes = (second: string) => ({
      "/nodebalancers/77/configs": [{ id: 5, port: 443 }],
      "/nodebalancers/77/configs/5/nodes": [
        node("192.168.140.7:18090", "UP"),
        node("192.168.141.8:18090", second),
      ],
    });
    expect(await api(nodes("UP")).health("77")).toEqual({
      id: "77",
      status: "active",
      allHealthy: true,
      targets: [
        { targetId: "192.168.140.7:18090", healthy: true, status: "UP" },
        { targetId: "192.168.141.8:18090", healthy: true, status: "UP" },
      ],
    });
    for (const status of ["DOWN", "unknown"]) {
      const { allHealthy, targets } = await api(nodes(status)).health("77");
      expect(allHealthy).toBe(false);
      expect(targets[1]).toMatchObject({ healthy: false, status });
    }
  });

  it("isn't healthy without a server", async () => {
    const empty = { "/nodebalancers/77/configs": [] };
    expect((await api(empty).health("77")).allHealthy).toBe(false);
  });

  it("says which Linodes can't have a private address, and what to do", async () => {
    const linode = (interfaces: string | undefined, network?: boolean) =>
      api({
        "/linode/instances/9": {
          id: 9,
          label: "shop",
          status: "running",
          interface_generation: interfaces,
        },
        "/linode/instances/9/configs": [
          { id: 1, label: "Ubuntu", helpers: network === undefined ? undefined : { network } },
        ],
      }).joinRefusal?.("9");
    expect(await linode("legacy_config", true)).toBeUndefined();
    expect(await linode(undefined)).toBeUndefined();
    expect(await linode("linode", true)).toContain("newer kind of network interfaces");
    expect(await linode("legacy_config", false)).toContain("Network Helper is off");
  });
});

describe("the address a Linode finds itself", () => {
  const command = definition.terraform.loadBalancerModule?.hostPrivateIp?.command ?? "";

  // Windows has no `ip`, and its shell is slow: this runs on Linux.
  it.skipIf(process.platform === "win32")(
    "is its own in the region's network, and no other",
    async () => {
      const work = await mkdtemp(join(tmpdir(), "opscrew-linode-ip-"));
      try {
        const read = async (
          addresses: readonly string[],
          route = "default via 203.0.113.1 dev eth0 proto static",
        ) => {
          const ip = [
            "#!/bin/sh",
            'case "$*" in',
            `  "-4 route show default") echo ${JSON.stringify(route)} ;;`,
            ...addresses.map((one) => {
              const [dev, address] = one.split(" ");
              return `  "-4 -o addr show dev ${dev}") echo "2: ${dev}    inet 203.0.113.9/24 brd 203.0.113.255 scope global ${dev}"; echo "2: ${dev}    inet ${address} scope global ${dev}" ;;`;
            }),
            "  *) exit 1 ;;",
            "esac",
          ].join("\n");
          await writeFile(join(work, "ip"), ip);
          await chmod(join(work, "ip"), 0o755);
          const env = { PATH: `${work}:${process.env.PATH}` };
          const answers = ["sh", "bash"].map((shell) => {
            const script = `set -eu\nX="\${X:-$(${command})}"\nprintf '[%s]' "$X"`;
            const { status, stdout, stderr } = spawnSync(shell, ["-c", script], {
              env,
              encoding: "utf8",
            });
            expect(status, stderr).toBe(0);
            return stdout;
          });
          expect(answers[0]).toBe(answers[1]);
          return answers[0];
        };
        expect(await read(["eth0 192.168.140.7/17"])).toBe("[192.168.140.7]");
        expect(await read(["eth0 192.168.128.1/17"])).toBe("[192.168.128.1]");
        // A network of Docker's, another private network, and none at all.
        expect(await read(["eth0 192.168.12.7/24"])).toBe("[]");
        expect(await read(["docker0 192.168.140.7/20"])).toBe("[]");
        expect(await read(["eth0 10.0.0.2/24"])).toBe("[]");
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    },
  );
});
