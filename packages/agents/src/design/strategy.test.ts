import {
  type DeployPlan,
  DeployPlanSchema,
  DeployProviderSchema,
  type DesignOption,
  onOneServer,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import {
  deploySentence,
  deployStrategyFor,
  keptDeploy,
  PORTAINER_RECREATE_NOTE,
  ROLLING_NOTE,
  SQLITE_RECREATE_NOTE,
  singleWebDeploy,
  singleWebRecreateNote,
  snapshotSettings,
  snapshotStopNote,
} from "./strategy";

function target(provider: DesignOption["target"]["provider"], memoryGb: number) {
  return {
    target: {
      provider,
      location: "nbg1",
      serverType: "cx",
      vcpus: 1,
      memoryGb,
      diskGb: 20,
      cpuType: "shared",
      architecture: "x86",
    },
  } satisfies Pick<DesignOption, "target">;
}

describe("deployStrategyFor", () => {
  it("rolls on a server with 1 GiB or more", () => {
    expect(deployStrategyFor(target("hetzner", 4))).toEqual({ strategy: "rolling" });
    expect(deployStrategyFor(target("digitalocean", 1))).toEqual({ strategy: "rolling" });
    expect(deployStrategyFor(target("own", 2))).toEqual({ strategy: "rolling" });
  });

  it("recreates below 1 GiB, saying why", () => {
    expect(deployStrategyFor(target("digitalocean", 0.5))).toEqual({
      strategy: "recreate",
      reason:
        "Each deploy stops the old version before the new one starts, because the server has 512 MB of memory, too little for two copies of the app. Requests wait meanwhile, so visitors see a short pause, not an error.",
    });
    // A server the user owns: the memory inspection read (a 1 GB machine reads as 0.9 GiB).
    expect(deployStrategyFor(target("own", 0.9)).strategy).toBe("recreate");
  });

  it("says so when the own server's memory could not be read", () => {
    expect(deployStrategyFor(target("own", 0.01)).reason).toBe(
      "Each deploy stops the old version before the new one starts, because OpsCrew could not read how much memory the server has. Requests wait meanwhile, so visitors see a short pause, not an error.",
    );
  });

  it("recreates an app on SQLite, saying that requests wait meanwhile", () => {
    expect(deployStrategyFor(target("hetzner", 4), true)).toEqual({
      strategy: "recreate",
      reason:
        "Each deploy stops the old version before the new one starts, because the app keeps its data in SQLite, which two copies must never write at once. Requests wait meanwhile, so visitors see a short pause, not an error.",
    });
  });

  it("always recreates in Portainer", () => {
    expect(deployStrategyFor(target("portainer", 0.01))).toEqual({
      strategy: "recreate",
      reason: PORTAINER_RECREATE_NOTE,
    });
  });

  it("rolls on a Docker Swarm in Portainer, except for an app on SQLite (113)", () => {
    const swarm = (sqlite: boolean) =>
      deployStrategyFor(target("portainer", 0.01), sqlite, false, true);
    expect(swarm(false)).toEqual({ strategy: "rolling" });
    expect(swarm(true)).toEqual({ strategy: "recreate", reason: SQLITE_RECREATE_NOTE });
  });

  it("always recreates when app.single is set, with the app.single reason (#623)", () => {
    expect(deployStrategyFor(target("hetzner", 4), false, true)).toEqual({
      strategy: "recreate",
      reason: singleWebRecreateNote({ provider: "hetzner" }),
    });
    expect(singleWebRecreateNote({ provider: "hetzner" })).toContain(
      "Requests wait meanwhile, so visitors see a short pause, not an error.",
    );
    expect(singleWebRecreateNote({ provider: "gcp" })).toContain(
      "Visitors get an error for that moment.",
    );
    expect(
      singleWebDeploy({ provider: "hetzner" }, { strategy: "rolling", drainSeconds: 45 }),
    ).toEqual({
      strategy: "recreate",
      drainSeconds: 45,
      reason: singleWebRecreateNote({ provider: "hetzner" }),
    });
  });
});

type PlanDeploy = Pick<DeployPlan, "target" | "deploy">;
type FreshDeploy = PlanDeploy & Pick<DeployPlan, "services">;

const HETZNER = {
  provider: "hetzner",
  mode: "vps-compose",
  location: "nbg1",
  serverType: "cx23",
  image: "ubuntu-24.04",
  backups: false,
  edge: "caddy",
} as const;
const OWN = {
  provider: "own",
  mode: "vps-compose",
  arch: "amd64",
  access: "public",
  edge: "caddy",
} as const;

/** A plan's target and deploy settings, with design's reason for a recreate on 512 MB. */
function planOn(target: DeployPlan["target"], memoryGb: number, drainSeconds = 30): FreshDeploy {
  const option = { target: { ...target, memoryGb } } as unknown as Pick<DesignOption, "target">;
  return { target, deploy: { ...deployStrategyFor(option), drainSeconds }, services: [] };
}

describe("keptDeploy", () => {
  it("keeps the user's strategy and drain on the same cloud server", () => {
    const fresh = planOn(HETZNER, 4);
    const user: PlanDeploy = {
      target: HETZNER,
      deploy: { strategy: "recreate", drainSeconds: 60 },
    };
    expect(keptDeploy(fresh, user)).toEqual({ strategy: "recreate", drainSeconds: 60 });
    const resized = planOn({ ...HETZNER, serverType: "cx33" }, 8);
    expect(keptDeploy(resized, user)).toEqual({ strategy: "rolling", drainSeconds: 60 });
  });

  it("rolls once the own server has more memory: the recreate was design's", () => {
    expect(keptDeploy(planOn(OWN, 2), planOn(OWN, 0.5, 45))).toEqual({
      strategy: "rolling",
      drainSeconds: 45,
    });
  });

  it("keeps a rolling the user set on their own server, however little memory it has", () => {
    const user: PlanDeploy = { target: OWN, deploy: { strategy: "rolling", drainSeconds: 45 } };
    expect(keptDeploy(planOn(OWN, 0.5), user)).toEqual({ strategy: "rolling", drainSeconds: 45 });
  });

  it("keeps the user's snapshot settings, whichever strategy wins", () => {
    const snapshots = { snapshots: true, keepSnapshots: 5 };
    const user: PlanDeploy = {
      target: HETZNER,
      deploy: { strategy: "recreate", drainSeconds: 60, ...snapshots },
    };
    expect(keptDeploy(planOn(HETZNER, 4), user)).toEqual({
      strategy: "recreate",
      drainSeconds: 60,
      ...snapshots,
    });
    const resized = planOn({ ...HETZNER, serverType: "cx33" }, 8);
    expect(keptDeploy(resized, user)).toEqual({
      strategy: "rolling",
      drainSeconds: 60,
      ...snapshots,
    });
  });

  it("always recreates in Portainer", () => {
    const portainer = {
      provider: "portainer",
      mode: "portainer-stack",
      environmentId: 1,
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "tunnel" },
    } as const;
    const fresh = planOn(portainer, 0.01);
    const user: PlanDeploy = {
      target: portainer,
      deploy: { strategy: "rolling", drainSeconds: 30 },
    };
    expect(keptDeploy(fresh, user)).toEqual(fresh.deploy);

    // On its Swarm the user's choice stays, and an earlier design's recreate gives way.
    const swarm = { ...portainer, swarm: true } as const;
    const rolling: FreshDeploy = {
      target: swarm,
      deploy: { strategy: "rolling", drainSeconds: 30 },
      services: [],
    };
    const chosen: PlanDeploy = {
      target: swarm,
      deploy: { strategy: "recreate", drainSeconds: 30 },
    };
    expect(keptDeploy(rolling, chosen)).toEqual(chosen.deploy);
    expect(keptDeploy(rolling, { ...fresh, target: swarm })).toEqual(rolling.deploy);
  });

  it("never keeps rolling when app.single is set (#623)", () => {
    const fresh = {
      ...planOn(HETZNER, 4),
      app: { single: true as const },
      deploy: singleWebDeploy(HETZNER, { drainSeconds: 30 }),
    };
    const user: PlanDeploy = {
      target: HETZNER,
      deploy: { strategy: "rolling", drainSeconds: 45 },
    };
    expect(keptDeploy(fresh, user)).toEqual({
      strategy: "recreate",
      reason: singleWebRecreateNote(HETZNER),
      drainSeconds: 45,
    });
  });
});

describe("the user's deploy.snapshotStop (#785)", () => {
  const service = (name: string, kind: string, enabled = true) => ({
    name,
    kind,
    version: "1",
    enabled,
    reason: "the app uses it",
    licence: "Apache-2.0",
    memoryMb: 512,
  });
  const base = testPlan();
  const plan = DeployPlanSchema.parse({
    ...base,
    services: [
      ...base.services,
      service("stream", "kafka"),
      service("search", "meilisearch", false),
    ],
  });
  const names = (...snapshotStop: string[]): DeployPlan["deploy"] => ({
    ...plan.deploy,
    snapshotStop,
  });
  /** What the plan's schema says to `deploy` with the settings a later design or a move keeps. */
  const problems = (next: DeployPlan, deploy: DeployPlan["deploy"]) =>
    DeployPlanSchema.safeParse({
      ...next,
      deploy: { ...next.deploy, ...snapshotSettings(next, deploy) },
    }).error?.issues;

  it("stays as it is while the plan can have it, also when it is empty", () => {
    for (const deploy of [names("stream"), names()]) {
      expect(snapshotSettings(plan, deploy)).toEqual({ snapshotStop: deploy.snapshotStop });
      expect(snapshotStopNote(plan, deploy)).toBeUndefined();
      expect(problems(plan, deploy)).toBeUndefined();
      const fresh = { ...plan, deploy: { strategy: "rolling" as const, drainSeconds: 30 } };
      expect(keptDeploy(fresh, { target: plan.target, deploy }).snapshotStop).toEqual(
        deploy.snapshotStop,
      );
    }
    expect(snapshotSettings(plan, plan.deploy)).toEqual({});
    expect(snapshotStopNote(plan, plan.deploy)).toBeUndefined();
  });

  it("loses only the names the new plan would refuse, each said with its reason", () => {
    const deploy = names("old", "stream", "search", "db");
    expect(DeployPlanSchema.safeParse({ ...plan, deploy }).success).toBe(false);
    expect(snapshotSettings(plan, deploy)).toEqual({ snapshotStop: ["stream"] });
    expect(problems(plan, deploy)).toBeUndefined();
    expect(snapshotStopNote(plan, deploy)).toBe(
      "Took old (the plan has no such service now), search (that service is turned off) and db (a snapshot copies postgres while it runs) out of deploy.snapshotStop, which is [stream] now.",
    );
    // An empty list is the user's own choice of no service, so the default doesn't come back.
    expect(snapshotSettings(plan, names("old"))).toEqual({ snapshotStop: [] });
    expect(snapshotStopNote(plan, names("old"))).toBe(
      "Took old (the plan has no such service now) out of deploy.snapshotStop, which is [] now, so each release's snapshot leaves out every service that must stop for a copy.",
    );
  });

  it("is left out where OpsCrew stops no service for a copy, and said so; an empty one stays", () => {
    const portainer: DeployPlan = {
      ...plan,
      target: {
        provider: "portainer",
        mode: "portainer-stack",
        environmentId: 1,
        arch: "amd64",
        redeploy: "updater",
        web: { mode: "tunnel" },
      },
    };
    const deploy = { ...names("stream"), keepSnapshots: 5 };
    expect(snapshotSettings(portainer, deploy)).toEqual({ keepSnapshots: 5 });
    expect(snapshotStopNote(portainer, deploy)).toBe(
      "deploy.snapshotStop (stream) is left out: OpsCrew stops no service for a copy on a Portainer target.",
    );
    expect(snapshotSettings(portainer, names())).toEqual({ snapshotStop: [] });
    expect(snapshotStopNote(portainer, names())).toBeUndefined();

    // Every other target by its name, never its id: a hosting account by what it is, not its panel.
    for (const provider of DeployProviderSchema.options) {
      if (onOneServer(provider) || provider === "localhost") continue;
      const note = snapshotStopNote({ target: { provider }, services: [] }, deploy);
      expect(note).toMatch(/for a copy on \S.*\.$/);
      expect(note).not.toContain(`on ${provider}.`);
      if (provider === "hosting") expect(note).toContain("on a hosting account.");
    }

    // A cluster takes none of the other settings either.
    const cluster = { target: { provider: "kubernetes" as const }, services: [] };
    const all = { ...deploy, snapshots: true };
    expect(snapshotSettings(cluster, all)).toEqual({});
    expect(snapshotStopNote(cluster, all)).toContain("deploy.snapshotStop (stream) is left out");
  });
});

describe("deploySentence", () => {
  it("names the user's choice, else design's reason", () => {
    const recreate = planOn(OWN, 0.5).deploy;
    const rolling = planOn(OWN, 2).deploy;
    expect(deploySentence(rolling, rolling)).toBe(ROLLING_NOTE);
    expect(deploySentence(recreate, recreate)).toBe(recreate.reason);
    expect(deploySentence({ strategy: "recreate", drainSeconds: 30 }, rolling)).toBe(
      "You chose recreate in opscrew/plan.yaml (deploy.strategy).",
    );
    expect(deploySentence({ strategy: "rolling", drainSeconds: 30 }, recreate)).toBe(
      "You chose rolling in opscrew/plan.yaml (deploy.strategy).",
    );
  });
});
