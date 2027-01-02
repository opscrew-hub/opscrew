/**
 * What the plan for a new server may change around a provider's load balancer (feature 126, D8 and
 * FR-12611): the new server's target in the lost one's place, and nothing the others serve through.
 */
import type { ResourceChange } from "@opscrew/contracts";
import { CLOUD_PROVIDERS } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import {
  type BalancerBounds,
  balancerChange,
  isBalancerSetting,
  leavesBalancer,
  servesUnrecorded,
} from "./lost-balancer";
import { newServerHealthy } from "./lost-balancer-steps";

const BOUNDS: BalancerBounds = {
  serves: true,
  address: "198.51.100.42",
  serving: ["web2", "web3"],
  servingIds: new Set(["5002", "5003"]),
  unnamed: 0,
  lostId: "5001",
  givenUp: [],
  givenUpIds: new Set(),
  givenUpUnnamed: 0,
};

interface Detail {
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  unknown?: Record<string, unknown>;
}

/** What {@link balancerChange} says of a plan that does `action` to `address`. */
function asked(
  address: string,
  action: ResourceChange["action"],
  detail: Detail = {},
  bounds: BalancerBounds = BOUNDS,
) {
  const [, , type = "", name = ""] = address.split(".");
  const { before = null, after = null, unknown = {} } = detail;
  const json = {
    resource_changes: [{ address, change: { before, after, after_unknown: unknown } }],
  };
  return balancerChange(
    { address, action, type, name, provider: "registry.opentofu.org/example/example" },
    json,
    bounds,
  );
}

/** The balancer with one list of its servers' ids going from `before` to `after`. */
const list = (
  before: readonly unknown[],
  after: readonly unknown[] | "unknown",
  bounds = BOUNDS,
  more: Detail = {},
) =>
  asked(
    "module.load_balancer.example_balancer.this",
    "update",
    {
      before: { name: "shop", targets: before, ...more.before },
      after: { name: "shop", ...(after === "unknown" ? {} : { targets: after }), ...more.after },
      unknown: { ...(after === "unknown" ? { targets: true } : {}), ...more.unknown },
    },
    bounds,
  );

describe("a domain that leads to the load balancer though the plan file doesn't say so", () => {
  const idle = { ...BOUNDS, serves: false };
  const plan = (address: string, before: Record<string, unknown> | null) => ({
    resource_changes: [{ address, change: { before, after: { content: "203.0.113.9" } } }],
  });

  it("is seen from its record, whatever its provider calls the value", () => {
    for (const before of [{ content: idle.address }, { type: "A", records: [idle.address] }]) {
      expect(servesUnrecorded(plan("module.dns.example_record.a", before), idle)).toBe(true);
      expect(servesUnrecorded(plan("module.dns.example_record.a", before), BOUNDS)).toBe(false);
    }
  });

  it("is nothing else: another address, a new record, another resource, or no known address", () => {
    const leads = { content: idle.address };
    const record = "module.dns.example_record.a";
    expect(servesUnrecorded(plan(record, { content: "203.0.113.8" }), idle)).toBe(false);
    expect(servesUnrecorded(plan(record, null), idle)).toBe(false);
    expect(servesUnrecorded(plan("module.load_balancer.example.this", leads), idle)).toBe(false);
    expect(servesUnrecorded(plan(record, leads), { ...idle, address: undefined })).toBe(false);
  });
});

describe("the plan for a new server behind the load balancer", () => {
  it("says nothing of what has nothing to do with it", () => {
    for (const address of ["module.server.example_server.this", "module.bucket.example.this"]) {
      expect(asked(address, "create")).toBeUndefined();
      expect(asked(address, "delete")).toBeUndefined();
    }
    expect(asked("module.server_web2.example_firewall.this", "create")).toBeUndefined();
  });

  it.each(["create", "update", "replace", "delete"] as const)(
    "may %s what is the lost server's own",
    (action) => {
      for (const module of ["load_balancer", "private_network"]) {
        expect(asked(`module.${module}.example_target.servers["app"]`, action)).toBe(true);
      }
    },
  );

  it.each(["create", "update", "replace", "delete"] as const)(
    "may not %s the target of a server that serves",
    (action) => {
      expect(asked('module.load_balancer.example_target.servers["web2"]', action)).toBe(
        "it belongs to web2, which serves your visitors now",
      );
    },
  );

  it.each(["create", "replace", "delete"] as const)(
    "may not %s the load balancer or its network",
    (action) => {
      expect(asked("module.load_balancer.example_balancer.this", action)).toContain(
        "the load balancer, which your other servers use",
      );
      expect(asked("module.private_network.example_network.this", action)).toContain(
        "the private network behind the load balancer, which your other servers use",
      );
    },
  );

  it("may not touch the domain while the load balancer serves it", () => {
    const record = "module.dns.example_record.a";
    expect(asked(record, "update")).toBe("the domain has to stay at the load balancer");
    expect(asked(record, "update", {}, { ...BOUNDS, serves: false })).toBeUndefined();
  });

  it("may not make a serving server anew", () => {
    expect(asked("module.server_web3.hcloud_server.this", "replace")).toBe(
      "web3 serves your visitors now",
    );
    expect(asked("module.server_web3.hcloud_server.this", "update")).toBe(
      "web3 serves your visitors now",
    );
  });

  it("may change who reaches a balancer that no visitor uses yet, and no target of it", () => {
    const prepared = { ...BOUNDS, serves: false };
    const sources = {
      before: { allowed_cidrs: ["192.0.2.0/24", "198.51.100.7/32"], firewall: [{ allow: ["a"] }] },
      after: { allowed_cidrs: ["192.0.2.0/24"], firewall: [{ allow: [] }] },
    };
    expect(list([5001, 5002, 5003], [5009, 5002, 5003], prepared, sources)).toBe(true);
    expect(list([5001, 5002, 5003], [5009, 5002, 5003], BOUNDS, sources)).toBe(
      "it changes the load balancer: allowed_cidrs, firewall",
    );
    expect(list([5001, 5002, 5003], [5009, 5002], prepared, sources)).toContain("targets");
  });

  describe("with another server given up too", () => {
    const bounds = { ...BOUNDS, givenUp: ["web4"], givenUpIds: new Set(["5004", "10.10.1.13"]) };

    it("may delete what the balancer and the network still have of it, and nothing else", () => {
      for (const address of [
        'module.load_balancer.example_target.servers["web4"]',
        'module.private_network.example_address.servers["web4"]',
      ]) {
        expect(asked(address, "delete", {}, bounds)).toBe(true);
        expect(leavesBalancer("web4", { address, action: "delete" })).toBe(true);
        expect(asked(address, "replace", {}, bounds)).not.toBe(true);
        expect(asked(address.replace("web4", "web2"), "delete", {}, bounds)).not.toBe(true);
      }
    });

    it("may take it out of the one list, by its id or its address", () => {
      expect(list([5001, 5002, 5003, 5004], [5009, 5002, 5003], bounds)).toBe(true);
      expect(list([5001, 5002, 5003, 5004], "unknown", bounds)).toBe(true);
      const addresses = ["10.10.1.10", "10.10.1.11", "10.10.1.13"];
      expect(list(addresses, addresses.slice(0, 2), bounds)).toBe(true);
      expect(list(addresses, addresses.slice(1, 2), bounds)).toContain("targets");
      expect(list([5001, 5002, 5003, 5004], [5009, 5002], bounds)).toContain("targets");
    });

    it("lets one leave under an unknown id only when every serving server's is known", () => {
      const nameless = { ...bounds, givenUpIds: new Set<string>(), givenUpUnnamed: 1 };
      expect(list([5001, 5002, 5003, 4711], [5009, 5002, 5003], nameless)).toBe(true);
      expect(list([5001, 5002, 5003, 4711, 4712], [5009, 5002, 5003], nameless)).not.toBe(true);
      const unsure = { ...nameless, unnamed: 1 };
      expect(list([5001, 5002, 5003, 4711], [5009, 5002, 5003], unsure)).toContain("targets");
    });
  });

  describe("while no visitor uses the balancer yet", () => {
    const prepared = { ...BOUNDS, serves: false };
    const does = (address: string, action: ResourceChange["action"], bounds = prepared) =>
      asked(`module.load_balancer.${address}`, action, {}, bounds);
    // Its name follows the addresses it lets in, so another one replaces it.
    const RULE = "upcloud_loadbalancer_frontend_rule.allowed";

    it.each(["create", "update", "replace", "delete"] as const)("may %s a rule of it", (action) => {
      expect(does(RULE, action)).toBe(true);
    });

    it("may not once it serves", () => {
      expect(does(RULE, "replace", BOUNDS)).toContain("which your other servers use");
    });

    it.each(["create", "replace", "delete"] as const)(
      "may not %s the balancer, its targets or its network",
      (action) => {
        for (const address of [
          "upcloud_loadbalancer.this",
          "upcloud_loadbalancer_backend.web",
          'upcloud_loadbalancer_static_backend_member.web["web2"]',
          "upcloud_floating_ip_address.this",
        ]) {
          expect(does(address, action), address).not.toBe(true);
        }
        expect(
          asked("module.private_network.upcloud_network.this", action, {}, prepared),
        ).toContain("the private network behind the load balancer");
      },
    );

    it("knows the settings of every provider's balancer", () => {
      const settings = CLOUD_PROVIDERS.flatMap(({ terraform }) =>
        Object.values(terraform.loadBalancerModule?.files ?? {}).flatMap((file) =>
          [...file.matchAll(/^resource "([^"]+)"/gm)].map(([, type = ""]) => type),
        ),
      ).filter((type) => isBalancerSetting({ type }));
      // A type listed here by mistake could be made anew: the rest holds servers or addresses.
      expect(settings.sort()).toEqual([
        "hcloud_load_balancer_service",
        "linode_firewall",
        "linode_nodebalancer_config",
        "ovh_cloud_loadbalancer_listener",
        "scaleway_lb_frontend",
        "upcloud_loadbalancer_frontend",
        "upcloud_loadbalancer_frontend_rule",
        "upcloud_loadbalancer_frontend_tls_config",
      ]);
    });
  });

  describe("with its servers in one list", () => {
    it("may put the new server in the lost one's place", () => {
      expect(list([5001, 5002, 5003], [5009, 5002, 5003])).toBe(true);
      expect(list(["5001", "5002", "5003"], ["5002", "5003"])).toBe(true);
      // The lost one went out of the list with its server.
      expect(list([5002, 5003], [5009, 5002, 5003])).toBe(true);
      // OpsCrew doesn't know the lost one's id, and one unknown server leaves.
      const unnamed = { ...BOUNDS, lostId: undefined };
      expect(list([4711, 5002, 5003], [5009, 5002, 5003], unnamed)).toBe(true);
      expect(list([4711, 4712, 5002, 5003], [5009, 5002, 5003], unnamed)).toContain("targets");
    });

    it("may not drop a server that serves, or one it doesn't know", () => {
      expect(list([5001, 5002, 5003], [5009, 5002])).toBe("it changes the load balancer: targets");
      expect(list([5001, 5002, 5003, 7777], [5009, 5002, 5003])).toContain("targets");
      expect(list([5001, 5002, 5003], [])).toContain("targets");
    });

    it("takes a list that is known after the apply only when every server in it is known", () => {
      expect(list([5001, 5002, 5003], "unknown")).toBe(true);
      expect(list([5001, 5002, 5003, 7777], "unknown")).toContain("targets");
    });

    it("may not change anything else of it", () => {
      const other = { before: { algorithm: "round_robin" }, after: { algorithm: "least" } };
      expect(list([5001, 5002, 5003], [5009, 5002, 5003], BOUNDS, other)).toBe(
        "it changes the load balancer: algorithm",
      );
      const computed = { before: { status: "active" }, unknown: { status: true } };
      expect(list([5001, 5002, 5003], [5009, 5002, 5003], BOUNDS, computed)).toBe(true);
    });

    it("refuses a change it can't read", () => {
      expect(asked("module.load_balancer.example_balancer.this", "update")).toContain(
        "can't read what changes in it",
      );
    });
  });
});

describe("whether the provider calls the new server healthy", () => {
  const server = { id: "5009", address: "10.10.1.10" };
  const says = (targets: Record<string, boolean>) =>
    newServerHealthy(
      {
        allHealthy: Object.values(targets).every((healthy) => healthy),
        targets: Object.entries(targets).map(([targetId, healthy]) => ({
          targetId,
          healthy,
          status: healthy ? "UP" : "DOWN",
        })),
      },
      server,
      2,
    );

  it.each([
    ["its id", "5009", "5002"],
    ["its private address", "10.10.1.10", "10.10.1.11"],
    ["that address with the port", "10.10.1.10:18090", "10.10.1.11:18090"],
    ["its name in the plan", "app", "web2"],
  ])("finds it by %s", (_what, mine, other) => {
    expect(says({ [mine]: true, [other]: false })).toBe(true);
    expect(says({ [mine]: false, [other]: true })).toBe(false);
  });

  it("without a name it knows, needs every server healthy", () => {
    expect(says({ "target-1": true, "target-2": true })).toBe(true);
    expect(says({ "target-1": true, "target-2": false })).toBe(false);
    // The balancer doesn't have the new one yet.
    expect(says({ "target-2": true })).toBe(false);
    expect(says({})).toBe(true);
  });
});
