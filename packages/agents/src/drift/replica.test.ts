/**
 * Drift and a PostgreSQL standby (057, T5790): the standby's container on its server is one of the
 * plan's components there, so drift never reports it as "not a component".
 */
import { describe, expect, it } from "vitest";
import { replicaWorld } from "../replica/__fixtures__/world";
import { freshFacts } from "../testing";
import { containerDifferences, expectedRuntimeFiles, runtimeFileDetails } from "./host";
import { serversDrift } from "./servers";

const DIRS = [
  {
    path: "/srv/apps/shop",
    kind: "dir" as const,
    owner: "deploy",
    group: "deploy",
    mode: "750",
  },
];

describe("drift with a PostgreSQL standby", () => {
  it("a standby's container on its server is no difference", async () => {
    const { plan } = await replicaWorld({ record: { server: "standby", major: 17 } });
    const differences = containerDifferences(
      plan,
      [{ name: "shop-db-1", running: true }],
      true,
      "standby",
    );
    expect(differences).toEqual([]);
  });

  it("misses the standby's env file on the app's server (093 review)", async () => {
    const { plan } = await replicaWorld();
    const onApp = {
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db" ? { ...s, replica: { server: "app" } } : s,
      ),
    };
    const expected = expectedRuntimeFiles(onApp, { opscrewVersion: "0.0.0" });
    expect(Object.keys(expected.serviceEnvFiles)).toContain("db.env");
    const facts = { ...freshFacts({ user: "deploy", privilege: "docker" }), dirs: DIRS };
    const missing = runtimeFileDetails(facts, "shop", expected, true);
    expect(missing.some((detail) => detail.startsWith("/srv/apps/shop/db.env "))).toBe(true);
  });

  it("misses the standby's env file on its own server", async () => {
    const w = await replicaWorld({ record: { server: "standby", major: 17 } });
    const found = await serversDrift(w.deps, w.plan, [], {
      services: { remote: w.services.remote as NonNullable<typeof w.services.remote> },
      inspect: async () => ({
        ...freshFacts({ user: "deploy", privilege: "docker" }),
        dirs: DIRS,
        network: { dropIn: null, interfaces: [], filterUnit: null, filters: [] },
      }),
    });
    const lines = found.map((d) => `${d.title}: ${d.detail}`);
    expect(
      lines.some((line) => line.startsWith("Server standby: ") && line.includes("db.env")),
    ).toBe(true);
  });

  it("still reports a container the plan doesn't run there", async () => {
    const { plan } = await replicaWorld({ record: { server: "standby", major: 17 } });
    const details = containerDifferences(
      plan,
      [
        { name: "shop-db-1", running: true },
        { name: "shop-cache-1", running: true },
      ],
      true,
      "standby",
    ).map((difference) => difference.detail);
    expect(details).toEqual([
      "cache runs on the server but is not a component in opscrew/plan.yaml any more (turned off or removed there): the next deploy removes it.",
    ]);
  });
});
