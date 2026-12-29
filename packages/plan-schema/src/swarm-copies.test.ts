// Feature 113: `app.replicas` and `target.overlayEncrypted`, both only on a Docker Swarm.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DeclaredAppSchema, type DeployPlan, DeployPlanSchema, parseArtifact } from "./index";
import { checkSwarmCopies, type SwarmCopiesPlanFields } from "./swarm-copies";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);
const fixture = async () =>
  parseArtifact("plan", await readFile(new URL("plan.yaml", FIXTURES), "utf8"), "plan.yaml");

const OWN = { provider: "own", mode: "vps-compose", arch: "amd64", access: "public" };
const PORTAINER = {
  provider: "portainer",
  mode: "portainer-stack",
  environmentId: 2,
  arch: "amd64",
  redeploy: "updater",
  web: { mode: "caddy" },
};

/** The fixture on `target`, with `app` and `extra` over it. */
function on(plan: DeployPlan, target: object, app: object = {}, extra: object = {}) {
  return { ...plan, target, app: { ...plan.app, ...app }, ...extra };
}

function issuesOf(plan: unknown): string[] {
  const result = DeployPlanSchema.safeParse(plan);
  return result.error?.issues.map((i) => `${i.path.join(".")} ${i.message}`) ?? [];
}

describe.each([
  ["an own Swarm", OWN],
  ["a Swarm in Portainer", PORTAINER],
])("app.replicas on %s (FR-11301, FR-11302)", (_name, target) => {
  const swarm = { ...target, swarm: true };

  it("takes 1 to 50 copies of a stateless app, and absent stays absent", async () => {
    const plan = await fixture();
    for (const replicas of [1, 3, 50]) {
      expect(DeployPlanSchema.parse(on(plan, swarm, { replicas })).app.replicas).toBe(replicas);
    }
    expect("replicas" in DeployPlanSchema.parse(on(plan, swarm)).app).toBe(false);
    for (const replicas of [0, 51, 1.5]) {
      expect(DeployPlanSchema.safeParse(on(plan, swarm, { replicas })).success).toBe(false);
    }
  });

  it("is refused without a Swarm, one copy included", async () => {
    const plan = await fixture();
    for (const replicas of [1, 3]) {
      expect(issuesOf(on(plan, target, { replicas }))).toEqual([
        "app.replicas is only for a Docker Swarm (target.swarm); remove it, or on servers run more copies with app.servers",
      ]);
    }
  });

  it("refuses more than one copy of an app that needs a recreate, in the whole plan", async () => {
    const plan = await fixture();
    const deploy = { ...plan.deploy, strategy: "recreate" };
    expect(issuesOf(on(plan, swarm, { replicas: 3 }, { deploy }))).toEqual([
      'app.replicas can\'t be more than 1: deploy.strategy "recreate" stops the old version before the new one starts, for an app that must not run twice; set deploy.strategy to "rolling", or remove app.replicas',
    ]);
    expect(issuesOf(on(plan, swarm, { replicas: 1 }, { deploy }))).toEqual([]);
  });

  it("takes target.overlayEncrypted: true only on the Swarm (FR-11304)", async () => {
    const plan = await fixture();
    const encrypted = { ...swarm, overlayEncrypted: true };
    expect(DeployPlanSchema.parse(on(plan, encrypted)).target).toMatchObject(encrypted);
    expect("overlayEncrypted" in DeployPlanSchema.parse(on(plan, swarm)).target).toBe(false);
    expect(issuesOf(on(plan, { ...target, overlayEncrypted: true }))).toEqual([
      "target.overlayEncrypted is only for a Docker Swarm (target.swarm): it encrypts the traffic between a Swarm's nodes; remove it",
    ]);
    const off = DeployPlanSchema.safeParse(on(plan, { ...swarm, overlayEncrypted: false }));
    expect(off.error?.issues.map((i) => i.path.join("."))).toEqual(["target.overlayEncrypted"]);
  });
});

describe("app.replicas on a server OpsCrew creates", () => {
  it("is refused, naming app.servers", async () => {
    const plan = await fixture();
    expect(issuesOf(on(plan, plan.target, { replicas: 2 }))[0]).toContain("app.servers");
  });
});

describe("what keeps an app to one copy (FR-11302)", () => {
  const Rules = z.custom<SwarmCopiesPlanFields>().superRefine(checkSwarmCopies);
  const BASE = {
    app: { replicas: 2 },
    target: { provider: "own", swarm: true },
    deploy: { strategy: "rolling" },
  } as const satisfies SwarmCopiesPlanFields;
  const messages = (plan: SwarmCopiesPlanFields) =>
    Rules.safeParse(plan).error?.issues.map((i) => i.message) ?? [];
  const recreate = { strategy: "recreate" };
  const volume = { name: "media", dir: "media" };

  it.each<[string, Partial<SwarmCopiesPlanFields>, string]>([
    ["SQLite", { storage: { sqlite: {} }, deploy: recreate }, "PostgreSQL"],
    ["kept files", { storage: { files: {} } }, "keep the files in object storage"],
    ["volumes", { storage: { volumes: [volume] } }, "storage.volumes"],
    ["app.single", { app: { replicas: 2, single: true }, deploy: recreate }, "app.single"],
    [
      "no web process",
      { app: { replicas: 2, healthCheck: { kind: "process" } }, deploy: recreate },
      "app.healthCheck",
    ],
    [
      "a game server",
      {
        app: { replicas: 2, healthCheck: {}, publicPorts: [{}] },
        gameServer: {},
        deploy: recreate,
      },
      "gameServer",
    ],
    [
      "public ports (default host mode)",
      { app: { replicas: 2, publicPorts: [{}] }, deploy: recreate },
      "app.publicPorts",
    ],
    [
      "public ports (explicit host mode)",
      { app: { replicas: 2, publicPorts: [{ publishMode: "host" }] } },
      "app.publicPorts",
    ],
  ])("%s: one message, naming it and what to do", (_name, part, named) => {
    const found = messages({ ...BASE, ...part });
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^can't be more than 1: .*remove app\.replicas$/);
    expect(found[0]).toContain(named);
    expect(messages({ ...BASE, ...part, app: { ...part.app, replicas: 1 } })).toEqual([]);
  });

  it("allows app.replicas > 1 on Swarm when every app.publicPorts entry uses publishMode: ingress (FR-11321)", async () => {
    const plan = await fixture();
    const target = { ...OWN, swarm: true };
    expect(
      issuesOf(
        on(plan, target, {
          replicas: 3,
          publicPorts: [{ port: 9000, protocol: "tcp", publishMode: "ingress" }],
        }),
      ),
    ).toEqual([]);
    // Mixing an ingress port with a host (or omitted) port still refuses replicas > 1.
    expect(
      issuesOf(
        on(plan, target, {
          replicas: 2,
          publicPorts: [
            { port: 9000, protocol: "tcp", publishMode: "ingress" },
            { port: 9001, protocol: "tcp" },
          ],
        }),
      ),
    ).toEqual([
      expect.stringContaining(
        'app.replicas can\'t be more than 1: the app opens public ports in "host" mode',
      ),
    ]);
  });

  it("is not a companion: every copy reaches it over the Swarm's network", async () => {
    const plan = await fixture();
    const image = {
      repository: "ghcr.io/acme/search",
      tag: "v1",
      digest: `sha256:${"a".repeat(64)}`,
    };
    const companions = [{ name: "search", image, memoryMb: 512 }];
    const target = { ...OWN, swarm: true };
    expect(issuesOf(on(plan, target, { replicas: 3 }, { companions }))).toEqual([]);
  });
});

describe("a declared app", () => {
  it("can't set app.replicas: design's plan holds it", () => {
    const declared = { schemaVersion: 1, app: { replicas: 2 } };
    expect(DeclaredAppSchema.safeParse(declared).success).toBe(false);
  });
});
