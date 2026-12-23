import type { PlanService, ProjectFacts } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appMemoryLimits } from "../shared/memory";
import { makeFacts, makeRequirements, testPlan } from "../testing";
import { designComponents } from "./components";

type Service = ProjectFacts["services"][number];
const PG: Service = { kind: "postgres", evidence: ["dependency:pg"] };
const facts = makeFacts({ services: [PG] });
/** What design says of PostgreSQL `version`'s single login on a Docker Swarm. */
const swarmLogins = (version: string) =>
  `db runs PostgreSQL ${version} with one login for your app and its migrations: on a Docker Swarm, the stack cannot run the one-time setup that makes separate ones.`;
const NOTICE_14 =
  "db runs PostgreSQL 14, so your app logs in as its superuser. Separate logins for the app and its migrations come with an upgrade to PostgreSQL 15 or later.";

/** The components designed for an app on PostgreSQL over a previous plan whose db is `db`. */
function over(db: Partial<PlanService>) {
  const plan = testPlan();
  const previous = {
    ...plan,
    services: plan.services.map((s) => (s.name === "db" ? ({ ...s, ...db } as PlanService) : s)),
  };
  return designComponents({ facts, requirements: makeRequirements(), previous });
}

describe("design and PostgreSQL's two logins (047)", () => {
  it("writes logins: separate on a new PostgreSQL 15 or later", () => {
    const { components, lines } = designComponents({ facts, requirements: makeRequirements() });
    expect(components.services).toEqual([
      expect.objectContaining({ kind: "postgres", version: "17", options: { logins: "separate" } }),
    ]);
    expect(lines.join("\n")).not.toContain("superuser");
  });

  it("keeps a pinned PostgreSQL 14 without logins, and its summary says they come with 15", () => {
    const { components, lines } = over({ version: "14", options: {} });
    expect(components.services[0]).toMatchObject({ version: "14", options: {} });
    expect(lines).toContain(NOTICE_14);
  });

  it("keeps a database from before 047 as it is: no switch, and no edit of yours named", () => {
    const { components, lines, keptChanges } = over({ options: {} });
    expect(components.services[0]?.options).toEqual({});
    expect(keptChanges.join("\n")).not.toContain("the service db");
    expect(lines.join("\n")).not.toContain("superuser");
  });

  it("writes neither logins nor the pooler on a Docker Swarm, whose stack runs no one-time setup (FR-7509)", () => {
    const requirements = makeRequirements({ provider: "portainer", region: undefined });
    const php = makeFacts({
      languages: ["php"],
      frameworks: [{ name: "laravel", path: "." }],
      services: [PG],
    });
    for (const app of [facts, php]) {
      const { components, lines } = designComponents({ facts: app, requirements, swarm: true });
      expect(components.services).toEqual([
        expect.objectContaining({ kind: "postgres", version: "17", options: {} }),
      ]);
      expect(lines).toContain(swarmLogins("17"));
      expect(lines.join("\n")).not.toContain("PgBouncer");
      // A single Docker host in Portainer still gets them.
      expect(
        designComponents({ facts: app, requirements }).components.services[0]?.options,
      ).toEqual(app === php ? { logins: "separate", pooler: "pgbouncer" } : { logins: "separate" });
    }
  });

  it("drops the logins and the pooler a previous plan had once the app moves to a Docker Swarm, and says so", () => {
    const plan = testPlan();
    const on = (db: Partial<PlanService>) =>
      designComponents({
        facts,
        requirements: makeRequirements({ provider: "portainer", region: undefined }),
        previous: {
          ...plan,
          services: plan.services.map((s) =>
            s.name === "db" ? ({ ...s, ...db } as PlanService) : s,
          ),
        },
        swarm: true,
      });
    const kept = on({
      options: { logins: "separate", pooler: "pgbouncer", poolSize: 40, maxClients: 400 },
    });
    expect(kept.components.services[0]?.version).toBe("17");
    expect(kept.components.services[0]?.options).toEqual({});
    expect(kept.lines).toContain(swarmLogins("17"));
    // An older PostgreSQL has one login there too, and no upgrade would change that.
    const old = on({ version: "14", options: {} });
    expect(old.lines).toContain(swarmLogins("14"));
    expect(old.lines).not.toContain(NOTICE_14);
  });

  it("keeps logins: separate on a design run again", () => {
    const { components, keptChanges } = over({ options: { logins: "separate" } });
    expect(components.services[0]?.options).toEqual({ logins: "separate" });
    expect(keptChanges).toEqual([]);
  });
});

describe("design and the pooler for PHP apps (050)", () => {
  const php = makeFacts({
    languages: ["php"],
    frameworks: [{ name: "laravel", path: "." }],
    services: [PG],
  });

  it("writes pooler: pgbouncer beside logins: separate for a new PHP app, with one line on why", () => {
    const { components, lines } = designComponents({
      facts: php,
      requirements: makeRequirements(),
    });
    expect(components.services).toEqual([
      expect.objectContaining({
        kind: "postgres",
        version: "17",
        options: { logins: "separate", pooler: "pgbouncer" },
      }),
    ]);
    // Sized with the server: its limit counts beside the database's.
    expect(appMemoryLimits(components)).toContainEqual({ name: "db-pooler", memoryMb: 32 });
    expect(lines).toContain(
      "PgBouncer (db-pooler, 32 MB) keeps a few connections to db open and hands them to each request in turn, where a PHP app would open a new one on every request. Migrations connect to db directly.",
    );
  });

  it("writes no pooler for an app in another language", () => {
    const { components, lines } = designComponents({ facts, requirements: makeRequirements() });
    expect(components.services[0]?.options).toEqual({ logins: "separate" });
    expect(lines.join("\n")).not.toContain("PgBouncer");
  });

  it("adds no pooler to a PHP app's database designed before, and keeps one there", () => {
    const plan = testPlan();
    const previous = (options: PlanService["options"]) => ({
      ...plan,
      services: plan.services.map((s) =>
        s.name === "db" ? ({ ...s, options } as PlanService) : s,
      ),
    });
    const without = designComponents({
      facts: php,
      requirements: makeRequirements(),
      previous: previous({ logins: "separate" }),
    });
    expect(without.components.services[0]?.options).toEqual({ logins: "separate" });
    const kept = designComponents({
      facts: php,
      requirements: makeRequirements(),
      previous: previous({ logins: "separate", pooler: "pgbouncer" }),
    });
    expect(kept.components.services[0]?.options).toEqual({
      logins: "separate",
      pooler: "pgbouncer",
    });
    expect(kept.keptChanges).toEqual([]);
  });
});
