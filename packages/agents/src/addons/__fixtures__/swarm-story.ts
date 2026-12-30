/**
 * The add-ons' life on a real Docker Swarm, the same on the user's own as on one in their Portainer
 * (feature 113, T11326; spec FR-11318): what each does for its user, with exactly what
 * `opscrew addon enable` and `opscrew provision` leave there. Tests only.
 */
import { readFile, writeFile } from "node:fs/promises";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MINUTES } from "../../provision/__fixtures__/swarm-nodes";
import { monitoringValues } from "../../provision/secrets";
import { generatedValuesFile } from "../../shared/app-secrets";
import type { TestPhaseDeps } from "../../testing";
import { addonDisable } from "../index";
import type { SwarmWorld } from "./swarm-world";

export interface SwarmStory {
  world: SwarmWorld;
  deps: TestPhaseDeps;
  provision(): Promise<void>;
  /** Deploys the app with the plan as it is now, and waits until it answers. */
  deployApp(version: string): Promise<void>;
  /** The plan with the app's database. */
  withDatabase: DeployPlan;
}

const STACKS = [
  "opscrew-beszel",
  "opscrew-gitea",
  "opscrew-grafana-cloud",
  "opscrew-headscale",
  "opscrew-monitoring",
];

/** Adds the story's chapters, which build on each other, to the suite around it. */
export function addonStory(story: () => SwarmStory): void {
  // `provision` waits until what it deployed runs, and would have warned here.
  afterEach(() => {
    expect(story().deps.reporter.text()).not.toContain("doesn't run whole");
  });

  let vpn: Awaited<ReturnType<SwarmWorld["joinVpn"]>>;
  let deployed = false;
  // Without the stacks, every later chapter would only wait for its time to run out.
  beforeEach((context) => context.skip(!deployed && !context.task.name.startsWith("deploys every")));

  it("deploys every add-on's stack whole, from a plan the schema takes", {
    timeout: 40 * MINUTES,
  }, async () => {
    const { world, provision, deployApp } = story();
    for (const kind of ["monitoring", "beszel", "grafana-cloud", "gitea", "headscale"] as const) {
      await world.enable(kind);
    }
    await provision();
    await deployApp("v0");
    expect(world.left().stacks).toEqual(STACKS);
    for (const stack of STACKS) await world.allUp(stack);
    deployed = true;
  });

  it("shows Beszel's hub both nodes with their figures", { timeout: 20 * MINUTES }, () =>
    story().world.beszelHubWorks());
  it("shows Grafana both nodes' figures and logs, without a token", {
    timeout: 20 * MINUTES,
  }, () => story().world.monitoringWorks());
  it("sends Grafana Cloud both kinds with the user's token", { timeout: 20 * MINUTES }, () =>
    story().world.grafanaCloudWorks());
  it("lets Gitea's administrator in", { timeout: 10 * MINUTES }, () => story().world.giteaWorks());

  it("lets nobody on the VPN reach anything while the plan has no private service", {
    timeout: 20 * MINUTES,
  }, async () => {
    vpn = await story().world.joinVpn();
    // The gateway reaches both, so only the policy is in the way.
    expect(vpn.fromGateway("box", 6379)).toContain("PONG");
    expect(vpn.fromGateway("app", 3000)).toContain("v0");
    expect(vpn.fromLaptop(6379)).toBe("");
    expect(vpn.fromLaptop(3000)).toBe("");
  });

  it("lets them reach the plan's database once it is there, and still nothing else", {
    timeout: 40 * MINUTES,
  }, async () => {
    const { deps, provision, deployApp, world, withDatabase } = story();
    const { app, services } = withDatabase;
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      DeployPlanSchema.parse({ ...(await world.saved()), app, services }),
    );
    await provision();
    await deployApp("v1");
    await world.allUp("opscrew-headscale");
    let answer = "";
    for (let tries = 0; tries < 20 && answer === ""; tries += 1) answer = vpn.fromLaptop(5432);
    expect(answer, vpn.said()).toMatch(/^[NS]/);
    const before = vpn.refused();
    expect(vpn.fromGateway("box", 6379)).toContain("PONG");
    expect(vpn.fromLaptop(6379)).toBe("");
    expect(vpn.fromGateway("app", 3000)).toContain("v1");
    expect(vpn.fromLaptop(3000)).toBe("");
    expect(vpn.refused()).toBeGreaterThan(before);
    expect(vpn.fromLaptop(5432)).toMatch(/^[NS]/);
  });

  it("keeps every secret out of what is shown, and finds no difference", {
    timeout: 20 * MINUTES,
  }, async () => {
    const { world, provision } = story();
    await world.secretsStaySecret();
    expect(await world.statusAndDrift()).toEqual([]);
    // Nothing left to do: a second run asks for no add-on.
    const { secrets, stacks } = world.left();
    await provision();
    expect(world.left()).toMatchObject({ secrets, stacks });
    expect(await world.statusAndDrift()).toEqual([]);
  });

  it("changes a setting with the password the running stack has, not with this computer's", {
    timeout: 20 * MINUTES,
  }, async () => {
    const { world, deps, provision } = story();
    const before = world.serviceEnv("opscrew-monitoring_grafana");
    const plan = await world.saved();
    const monitoring = plan.observability?.monitoring;
    if (monitoring === undefined) throw new Error("The plan has no monitoring.");
    const retention = { ...monitoring.retention, metricsDays: 16 };
    await writeArtifact(
      "plan",
      deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...plan,
        observability: { ...plan.observability, monitoring: { ...monitoring, retention } },
      }),
    );
    // As on a computer that never had it, or after another project took the add-on over.
    const file = generatedValuesFile(deps);
    const kept = await readFile(file, "utf8");
    const password = (await monitoringValues(deps))?.grafanaAdminPassword ?? "";
    expect(before).toContain(password);
    await writeFile(file, kept.replace(password, [...password].reverse().join("")));
    await provision();
    await writeFile(file, kept);
    await world.allUp("opscrew-monitoring");
    expect(world.serviceArgs("opscrew-monitoring_prometheus")).toContain("16d");
    expect(world.serviceEnv("opscrew-monitoring_grafana")).toBe(before);
    expect(await world.statusAndDrift()).toEqual([]);
  });

  it("goes from Beszel's hub to an agent of the user's own hub", {
    timeout: 30 * MINUTES,
  }, async () => {
    const { world, deps, provision } = story();
    await addonDisable(deps, await world.saved(), "beszel");
    expect(await world.statusAndDrift()).toEqual([
      "Add-on stack opscrew-beszel is still on the Swarm after it was turned off",
    ]);
    await provision();
    expect(world.left().stacks).toEqual(STACKS.filter((stack) => stack !== "opscrew-beszel"));
    expect(world.left().secrets.filter((name) => name.includes("beszel"))).toEqual([]);
    await world.beszelAgentWorks();
  });

  it("removes each stack that is turned off with its secrets, and keeps its data", {
    timeout: 20 * MINUTES,
  }, async () => {
    const { world, deps, provision } = story();
    for (const kind of ["monitoring", "beszel", "grafana-cloud", "gitea", "headscale"] as const) {
      await addonDisable(deps, await world.saved(), kind);
    }
    await provision();
    const { stacks, secrets, volumes } = world.left();
    expect(stacks).toEqual([]);
    expect(secrets).toEqual([]);
    expect(volumes).toEqual(
      expect.arrayContaining([
        "opscrew-gitea_gitea_data",
        "opscrew-headscale_headscale_data",
        "opscrew-monitoring_prometheus_data",
      ]),
    );
  });
}
