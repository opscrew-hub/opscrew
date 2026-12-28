// Feature 120: an admin page is published on the app's server's WireGuard address, only once a
// device is granted it (FR-12002, D3).
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { withPlacement, withServices } from "../catalog/__fixtures__/plans";
import { nativePlan } from "../workflow/__fixtures__/native-servers";
import { checkAdminPagePorts, publishedOnNetwork, publishedPages, renderCompose } from "./index";

const DASHBOARD = { name: "dashboard", port: 8080 };
const SEARCH = { name: "search-admin", port: 9001, companion: "search" };

/** The web app with a companion `search` and a laptop on its network, without pages. */
function basePlan(kind: "valkey" | "postgres" = "valkey"): DeployPlan {
  const plan = withPlacement(withServices([{ kind }]), { devices: ["laptop"] });
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    companions: [
      {
        name: "search",
        image: { repository: "example/search", tag: "1", digest: `sha256:${"a".repeat(64)}` },
        memoryMb: 256,
        publicPorts: [{ port: 7700, protocol: "tcp" }],
      },
    ],
  });
}

/** `plan` with `adminPorts`, the laptop granted each page in `granted`. */
function withPages(
  plan: DeployPlan,
  adminPorts: DeployPlan["adminPorts"],
  granted: readonly string[] = [],
): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    adminPorts,
    network: {
      ...plan.network,
      grants: granted.map((service) => ({ device: "laptop", service, access: "admin" })),
    },
  });
}

const portsOf = (plan: DeployPlan) => {
  const { services } = parse(renderCompose(plan).content) as {
    services: Record<string, { ports?: string[] }>;
  };
  return { app: services.app?.ports, search: services.search?.ports };
};

describe("an admin page in Docker (feature 120)", () => {
  it("is not published at all without a grant: the files are the same as without the page", () => {
    const plan = basePlan();
    const listed = withPages(plan, [DASHBOARD, SEARCH]);
    expect(publishedPages(listed)).toEqual([]);
    expect(renderCompose(listed)).toEqual(renderCompose(plan));
    expect(portsOf(listed)).toEqual({ app: undefined, search: ["7700:7700/tcp"] });
  });

  it("is published on the WireGuard address alone once a device is granted it", () => {
    const plan = withPages(basePlan(), [DASHBOARD, SEARCH], ["dashboard", "search-admin"]);
    expect(portsOf(plan)).toEqual({
      app: ["10.200.4.1:8080:8080"],
      search: ["7700:7700/tcp", "10.200.4.1:9001:9001"],
    });
    expect(publishedPages(plan)).toEqual([
      { page: "dashboard", service: "app", port: 8080, address: "10.200.4.1" },
      { page: "search-admin", service: "search", port: 9001, address: "10.200.4.1" },
    ]);
    // Never on every address, which Compose does for a port without one.
    for (const port of ["8080", "9001"]) {
      const lines = renderCompose(plan).content.split("\n");
      const bound = lines.filter((line) => line.includes(`:${port}`));
      expect(bound.map((line) => line.trim())).toEqual([`- 10.200.4.1:${port}:${port}`]);
    }
  });

  it("publishes only the page that is granted", () => {
    const plan = withPages(basePlan(), [DASHBOARD, SEARCH], ["search-admin"]);
    expect(portsOf(plan)).toEqual({
      app: undefined,
      search: ["7700:7700/tcp", "10.200.4.1:9001:9001"],
    });
  });

  it("is no service's port, which the deploy repairs before the release command", () => {
    const plan = withPages(basePlan(), [DASHBOARD], ["dashboard"]);
    expect(publishedOnNetwork(plan, "app")).toEqual([]);
  });

  it("leaves a native game's own page to the host", () => {
    const base = withPlacement(nativePlan("hetzner"), { devices: ["laptop"] });
    const plan = withPages(base, [DASHBOARD], ["dashboard"]);
    expect(publishedPages(plan)).toEqual([]);
    expect(renderCompose(plan)).toEqual(renderCompose(base));
  });

  it("refuses the port of a service or a dashboard, before anything is rendered (FR-12006)", () => {
    const page = { ...DASHBOARD, port: 5432 };
    const plan = withPages(basePlan("postgres"), [page]);
    const refusal = "The admin page dashboard can't use port 5432: it is the service db's port.";
    expect(() => checkAdminPagePorts(plan)).toThrow(refusal);
    expect(() => renderCompose(plan)).toThrow(refusal);
    expect(() => checkAdminPagePorts(withPages(basePlan(), [page]))).not.toThrow();

    const portainer = { enabled: true, version: "2.33.1", access: "local" as const };
    const beside = withPages({ ...basePlan(), portainer }, [{ ...DASHBOARD, port: 9443 }]);
    expect(() => checkAdminPagePorts(beside)).toThrow("it is Portainer's port");
  });
});
