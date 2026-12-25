// Feature 106 (T10606, FR-10613): `tuning` in opscrew/plan.yaml.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  type DeployPlan,
  DeployPlanSchema,
  hostTuning,
  parseArtifact,
  serviceTuning,
  tunableServices,
  tunedServers,
  tuningThatFits,
} from "./index";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

async function plan(over: Record<string, unknown> = {}) {
  const base = parseArtifact(
    "plan",
    await readFile(new URL("plan.yaml", FIXTURES), "utf8"),
    "fixture",
  );
  return { ...base, ...over };
}
const issues = async (tuning: unknown, over: Record<string, unknown> = {}) =>
  (DeployPlanSchema.safeParse(await plan({ ...over, tuning })).error?.issues ?? []).map(
    (issue) => `${issue.path.join(".")} ${issue.message}`,
  );

describe("tuning in the plan", () => {
  it("is absent from a plan without it", async () => {
    expect("tuning" in DeployPlanSchema.parse(await plan())).toBe(false);
  });

  it("holds settings of the server and of one container", async () => {
    const parsed: DeployPlan = DeployPlanSchema.parse(
      await plan({
        tuning: [
          { setting: "vm.swappiness", value: 10 },
          { setting: "transparent-hugepages", value: "madvise" },
          { setting: "net.core.somaxconn", value: 8192, service: "app" },
          { setting: "net.ipv4.ip_local_port_range", value: "15000 64999", service: "app" },
        ],
      }),
    );
    expect(hostTuning(parsed)).toEqual({
      "vm.swappiness": "10",
      "transparent-hugepages": "madvise",
    });
    expect(hostTuning(parsed, "web-2")).toEqual({});
    expect(serviceTuning(parsed, "app")).toEqual({
      "net.core.somaxconn": "8192",
      "net.ipv4.ip_local_port_range": "15000 64999",
    });
    expect(tunedServers(parsed)).toEqual(["app"]);
    expect(tunableServices(parsed)).toContain("app");
  });

  it.each([
    [
      { setting: "vm.swappiness", value: 101 },
      "tuning.0.value must be a whole number from 1 to 100",
    ],
    [{ setting: "vm.overcommit_memory", value: 2 }, "tuning.0.value must be 1"],
    [
      { setting: "transparent-hugepages", value: "always" },
      "tuning.0.value must be madvise or never",
    ],
    [{ setting: "net.core.rmem_max", value: "8388608" }, "tuning.0.value must be a whole number"],
    [
      { setting: "vm.swappiness", value: 10, service: "app" },
      "tuning.0.service can't be set for vm.swappiness",
    ],
    [{ setting: "open-files", value: 4096 }, "tuning.0.service is needed for open-files"],
    [
      { setting: "open-files", value: 4096, service: "nope" },
      "tuning.0.service must be a container of this app: app",
    ],
    [
      { setting: "vm.swappiness", value: 10, server: "nope" },
      "tuning.0.server must be a server of this app: app",
    ],
    [
      { setting: "net.core.somaxconn", value: 8192, service: "app", server: "app" },
      "tuning.0.server can't be together with service",
    ],
    [
      { setting: "net.ipv4.ip_local_port_range", value: "64999 15000", service: "app" },
      "tuning.0.value must be two ports",
    ],
    [{ setting: "kernel.panic", value: 1 }, "tuning.0.setting"],
  ])("refuses %j", async (entry, message) => {
    expect((await issues([entry]))[0]).toContain(message);
  });

  it("refuses the same setting twice in one place", async () => {
    const entry = { setting: "vm.swappiness", value: 10 };
    expect(await issues([entry, { ...entry, server: "app" }])).toEqual([
      "tuning.1.setting repeats vm.swappiness for the same place",
    ]);
  });
});

describe("where tuning doesn't exist", () => {
  // The rule alone: the other targets' plans differ in more than the target.
  it.each([
    ["localhost", "on this computer"],
    ["portainer", "with"],
    ["hosting", "with"],
    ["cloudflare-workers", "with"],
    ["github-pages", "with"],
    ["aws", "with"],
  ])("refuses it on %s and says why", async (provider, where) => {
    const { tuningIssues } = await import("./tuning");
    const [issue, ...rest] = tuningIssues({
      ...DeployPlanSchema.parse(await plan()),
      target: { provider } as never,
      tuning: [{ setting: "vm.swappiness", value: 10 }],
    });
    expect(rest).toEqual([]);
    expect(issue?.path).toEqual(["tuning"]);
    expect(issue?.message).toContain(`is refused ${where}`);
    expect(issue?.message).toContain(
      "only on a server it created or one you gave it that runs the app in Docker Compose; remove tuning",
    );
  });

  it("refuses it for a preview environment", async () => {
    const { tuningIssues } = await import("./tuning");
    const base = DeployPlanSchema.parse(await plan());
    const [issue] = tuningIssues({
      ...base,
      environment: { name: "preview", previews: {} } as never,
      tuning: [{ setting: "vm.swappiness", value: 10 }],
    });
    expect(issue?.message).toContain("refused for a preview environment");
  });

  it("refuses it on a Docker Swarm, which OpsCrew's host plan never sets up", async () => {
    const { tuningIssues } = await import("./tuning");
    const issue = tuningIssues({
      ...DeployPlanSchema.parse(await plan()),
      target: { provider: "own", swarm: true } as never,
      tuning: [{ setting: "net.core.somaxconn", value: 8192, service: "app" }],
    })[0];
    expect(issue?.message).toContain("is refused with your own Docker Swarm");
  });
});

describe("tuning after the plan changed", () => {
  const swappiness = { setting: "vm.swappiness", value: 10 } as const;
  const app = { setting: "net.core.somaxconn", value: 8192, service: "app" } as const;

  it("drops what has no server or container any more, and nothing else", async () => {
    const base = DeployPlanSchema.parse(await plan());
    const gone = [
      { ...swappiness, server: "web-2" },
      { ...app, service: "gone" },
    ];
    expect(tuningThatFits(base, [swappiness, ...gone, app])).toEqual({
      kept: [swappiness, app],
      dropped: gone,
    });
    // A wrong value stays, for the plan's own error to name.
    const wrong = { ...swappiness, value: 900 };
    expect(tuningThatFits(base, [wrong])).toEqual({ kept: [wrong], dropped: [] });
    expect(tuningThatFits(base, undefined)).toEqual({ dropped: [] });
  });

  it("drops everything on a target without a server", async () => {
    const base = DeployPlanSchema.parse(await plan());
    const moved = { ...base, target: { provider: "portainer" } as never };
    expect(tuningThatFits(moved, [swappiness, app])).toEqual({ dropped: [swappiness, app] });
  });
});
