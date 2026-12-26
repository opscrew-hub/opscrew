import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { movePlan } from "../testing";
import {
  type CloudFacts,
  requireFits,
  requireLeavable,
  requireServerTarget,
} from "./managed-back-check";

const next = movePlan();
const [db] = next.services;
const service = (kind: string, name: string, version = "8", options = {}) => ({
  ...db,
  kind,
  name,
  version,
  options,
});
const server = (...services: object[]) => ({ ...next, services }) as unknown as DeployPlan;

const COMPUTES = { aws: "ecs-fargate", azure: "container-apps", gcp: "cloud-run" } as const;
const SERVICES = { aws: "rds", azure: "flexible", gcp: "cloud-sql" } as const;

/** The app at `provider`, with a database of `kind` and the other `components`. */
function cloud(
  provider: keyof typeof SERVICES = "aws",
  kind: "postgres" | "mysql" | null = "postgres",
  components = {},
): DeployPlan {
  const database = kind && { service: `${SERVICES[provider]}-${kind}`, config: {} };
  return {
    ...next,
    services: [],
    target: {
      provider,
      compute: COMPUTES[provider],
      components: { ...(database && { database }), ...components },
    },
  } as unknown as DeployPlan;
}

const fits = (
  old: DeployPlan,
  plan: DeployPlan,
  facts: CloudFacts & { empty?: string[] } = { version: "17.5" },
) => requireFits(old, plan, { where: "your new server", ...facts });

const POSTGRES = service("postgres", "db", "17");
const MYSQL = service("mysql", "db", "8.4");

describe("where an app goes from a cloud (feature 104)", () => {
  const options = {};
  it("takes a provider's server and the user's own", () => {
    expect(() => requireServerTarget(cloud(), "hetzner", options)).not.toThrow();
    expect(() => requireServerTarget(cloud(), "own", options)).not.toThrow();
  });

  it.each([
    ["aws", "already runs on AWS"],
    ["gcp", "from AWS to Google Cloud"],
    ["portainer", "from AWS to a Portainer"],
    ["localhost", "This computer runs a copy"],
    ["cloudflare-workers", "between a site host and a server"],
    ["hosting", "from AWS there"],
  ])("refuses %s in a plain sentence", (to, said) => {
    expect(() => requireServerTarget(cloud(), to, options)).toThrow(said);
    expect(() => requireServerTarget(cloud(), to, options)).toThrow("Nothing was changed.");
  });

  it("refuses a server beside another app, one at home and a lost one", () => {
    const refused = (to: string, more: object) => () => requireServerTarget(cloud(), to, more);
    expect(refused("own", { sharedServer: { dir: "../shop" } })).toThrow("beside another app");
    expect(refused("own", { ownServer: { home: {} } })).toThrow("server at home");
    expect(refused("hetzner", { serverLost: true })).toThrow("not on a server that can be lost");
  });
});

describe("what a move from a cloud takes (feature 104)", () => {
  it("refuses a database it can't copy out and a promoted environment, both at once", () => {
    const old = {
      ...cloud("aws", null, { database: { service: "aurora-dsql", config: {} } }),
      environment: { deploySource: { from: "promote", environment: "staging" } },
    } as unknown as DeployPlan;
    expect(() => requireLeavable(old, "your new server")).toThrow(
      /out of aurora-dsql[\s\S]*opscrew promote/,
    );
    expect(() => requireLeavable(cloud(), "your new server")).not.toThrow();
  });

  it.each([
    ["aws", "ecs-fargate"],
    ["gcp", "cloud-run"],
    ["azure", "container-apps"],
  ] as const)("takes workers and scheduled jobs along from %s", (provider, compute) => {
    const old = cloud(provider);
    const one = (name: string) => ({ name, command: "node it.js", enabled: true });
    const processes = { ...old.processes, workers: [one("mailer")], cron: [one("nightly")] };
    const plan = { ...old, processes, target: { ...old.target, compute } };
    expect(() => requireLeavable(plan as unknown as DeployPlan, "your new server")).not.toThrow();
  });

  it("refuses a design without a worker or job that runs at the cloud", () => {
    const old = cloud();
    const one = (name: string, enabled = true) => ({ name, command: "node it.js", enabled });
    const processes = { workers: [one("mailer"), one("off", false)], cron: [one("nightly")] };
    const plan = { ...old, processes } as unknown as DeployPlan;
    expect(() => fits(plan, server(POSTGRES))).toThrow("doesn't run mailer and nightly");
    const same = { ...server(POSTGRES), processes } as unknown as DeployPlan;
    expect(() => fits(plan, same)).not.toThrow();
  });

  it.each([
    ["aws", "postgres", "17.5", POSTGRES],
    ["aws", "postgres", "16.9", POSTGRES],
    ["gcp", "postgres", "POSTGRES_16", POSTGRES],
    ["azure", "mysql", "8.0.21", MYSQL],
    ["gcp", "mysql", "MYSQL_8_4", MYSQL],
  ] as const)("takes %s's %s %s", (provider, kind, version, database) => {
    expect(() => fits(cloud(provider, kind), server(database), { version })).not.toThrow();
  });

  it.each([
    ["a newer PostgreSQL", "postgres", "POSTGRES_18", POSTGRES, "postgres 18, and db"],
    ["a newer MySQL", "mysql", "9.1.0", MYSQL, "mysql 9.1, and db"],
    ["a version it doesn't know", "postgres", undefined, POSTGRES, "didn't say which version"],
    ["MySQL to MariaDB", "mysql", "8.4", service("mariadb", "db", "11.8"), "mariadb for the app's"],
    ["PostgreSQL to MySQL", "postgres", "17", MYSQL, "mysql for the app's postgres"],
  ] as const)("refuses %s", (_what, kind, version, database, said) => {
    const run = () => fits(cloud("aws", kind), server(database), { version });
    expect(run).toThrow(said);
    expect(run).toThrow("Nothing was changed.");
  });

  it("refuses a design without the app's database, or with one it doesn't have", () => {
    expect(() => fits(cloud(), server())).toThrow("no database for the app's postgres one");
    expect(() => fits(cloud("aws", null), server(POSTGRES), {})).toThrow(
      "keepExternalServices.postgres: true",
    );
    expect(() => fits(cloud("aws", null), server(), {})).not.toThrow();
  });

  it("names the extensions the app uses that the server wouldn't have, and what to do", () => {
    const facts = { version: "17", extensions: ["pgcrypto", "vector", "postgis"] };
    expect(() => fits(cloud(), server(POSTGRES), facts)).toThrow(
      /the extensions vector and postgis, .*declared\.yaml/,
    );
    const both = service("postgres", "db", "17", { extensions: ["vector", "postgis"] });
    expect(() => fits(cloud(), server(both), facts)).not.toThrow();
    expect(() =>
      fits(cloud(), server(POSTGRES), { version: "17", extensions: ["pg_cron"] }),
    ).toThrow(/the extension pg_cron, .*DROP EXTENSION/);
  });

  it("asks before a queue's jobs are lost, and knows no other --empty", () => {
    const old = cloud("aws", "postgres", { cache: { service: "elasticache", config: {} } });
    const queue = server(POSTGRES, service("valkey", "jobs", "8", { mode: "queue" }));
    const version = "17";
    expect(() => fits(old, queue)).toThrow("--empty jobs");
    expect(() => fits(old, queue, { version, empty: ["jobs"] })).not.toThrow();
    expect(() => fits(old, queue, { version, empty: ["db"] })).toThrow("--empty db");
    expect(() => fits(old, server(POSTGRES))).toThrow("no cache, and the app uses one");
  });

  it("refuses files without a bucket for them, and every file of Azure's and Google Cloud's", () => {
    const files = { count: 3, bytes: 5_000_000 };
    const bucket = { ...server(POSTGRES), storage: { objectStorage: {} } } as unknown as DeployPlan;
    const facts = { version: "17", files };
    expect(() => fits(cloud(), server(POSTGRES), facts)).toThrow(
      /3 files[\s\S]*keepExternalServices\.s3: false/,
    );
    expect(() => fits(cloud(), bucket, facts)).not.toThrow();
    for (const id of ["azure", "gcp"] as const) {
      expect(() => fits(cloud(id), bucket, facts)).toThrow("own library and no key");
    }
    expect(() => fits(cloud("gcp"), bucket, facts)).toThrow("reach the bucket with an S3 client");
    expect(() => fits(cloud("azure"), bucket, facts)).toThrow("in an S3-compatible bucket");
    const none = { version: "17", files: { count: 0, bytes: 0 } };
    expect(() => fits(cloud("gcp"), server(POSTGRES), none)).not.toThrow();
  });

  it.each([
    ["more servers", { servers: [{ name: "db1" }] }, "1 more server beside the app's (db1)"],
    ["another edge", { dns: { ...next.dns, edge: "bunny" } }, "has bunny in front"],
    ["Portainer", { portainer: {} }, "Portainer beside the app"],
    ["Beszel", { observability: { beszel: { access: "subdomain" } } }, "Beszel at a subdomain"],
    ["Access", { security: { cloudflareAccess: {} } }, "Cloudflare Access in front"],
    ["a load balancer", { scaling: { loadBalancer: {} } }, "has a load balancer"],
  ])("refuses a design with %s", (_what, more, said) => {
    const plan = { ...server(POSTGRES), ...more } as unknown as DeployPlan;
    expect(() => fits(cloud(), plan)).toThrow(said);
  });

  it("names every reason at once", () => {
    const plan = server(POSTGRES, service("meilisearch", "search"));
    expect(() => fits(cloud(), plan, { version: "18.1", files: { count: 1, bytes: 1 } })).toThrow(
      /postgres 18[\s\S]*search \(meilisearch\)[\s\S]*has 1 file/,
    );
  });
});
