import { readdir } from "node:fs/promises";
import { exists, findExecutable } from "@opscrew/core";
import { webPortsOpenTo } from "@opscrew/iac-templates";
import { DeployPlanSchema, type DesignOption, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { createTestPhaseDeps, moveHarness, provisioned, testKeyMaker } from "../testing";
import { caught, run } from "./__fixtures__/assert";
import { startMove, targetOf } from "./start";

/** A design option on `provider`, as design builds them. */
function option(provider: DesignOption["target"]["provider"]): DesignOption {
  return {
    id: `${provider}-option`,
    title: "An option",
    summary: "A server for the app.",
    target: {
      provider,
      location: "nbg1",
      serverType: "cpx22",
      vcpus: 2,
      memoryGb: 4,
      diskGb: 80,
      cpuType: "shared",
      architecture: "x86",
    },
    services: [],
    externalServices: [],
    backups: true,
    cost: {
      monthly: { amount: 7.99, currency: "EUR" },
      breakdown: [{ item: "server", monthly: { amount: 7.99, currency: "EUR" } }],
      pricesIncludeVat: false,
      source: "static",
      asOf: "2026-10-23T00:00:00.000Z",
    },
    fitsBudget: true,
    recommended: true,
    tradeoffs: [],
  };
}

describe("targetOf: the new target of a move", () => {
  it("is the chosen server, with the provider's default image and the old proxy", () => {
    expect(targetOf(option("hetzner"), "nginx")).toEqual({
      provider: "hetzner",
      mode: "vps-compose",
      location: "nbg1",
      serverType: "cpx22",
      image: "ubuntu-24.04",
      backups: true,
      edge: "nginx",
    });
  });
});

describe("startMove: an app with a private network", () => {
  it("refuses while public SSH is closed, before any change or connection", async () => {
    const commands: string[] = [];
    const deps = await createTestPhaseDeps({
      runner: {
        async run(command) {
          commands.push(command);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    });
    const { servers: _none, ...base } = splitPlan();
    const single = {
      ...base,
      services: base.services.map(({ server: _s, ...service }) => service),
    };
    const { network } = allocateNetwork(single, {}, testKeyMaker());
    const plan = withNetwork(single, { ...network, publicSsh: false });
    const error = await startMove(deps, plan, {}).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("Public SSH is closed"),
      hint: expect.stringContaining("`opscrew secure --open-public-ssh`"),
    });
    expect(commands).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))(
  "opscrew retarget of a first app whose firewall still has what other apps needed (108)",
  () => {
    it("target.sharedPorts: stops before any change, naming design and provision", async () => {
      const h = await moveHarness();
      const sharedPorts = [{ app: "valheim", port: 2456, protocol: "udp" }];
      const plan = DeployPlanSchema.parse({ ...h.plan, target: { ...h.plan.target, sharedPorts } });
      await writeArtifact("plan", h.paths.files.plan, plan);
      const mark = h.events.length;
      const error = await caught(run(h));
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "The firewall of shop's server still has what other apps there needed (target.sharedPorts in opscrew/plan.yaml), and a move doesn't change the old server's firewall. Nothing was changed.",
        hint: `Run \`opscrew design\`, which takes out what no app there needs any more, then \`opscrew provision\`, which changes the firewall. Then run \`opscrew retarget --to ${h.to}\` again.`,
      });
      expect(h.events.slice(mark)).toEqual([]);
      expect(h.handler.requests).toEqual([]);
    });

    it("web ports the last provision opened otherwise than the plan asks: stops, naming provision", async () => {
      const h = await moveHarness();
      expect(webPortsOpenTo(h.plan)).toBe("cloudflare");
      await writeArtifact("plan", h.paths.files.plan, provisioned(h.plan, "any"));
      const mark = h.events.length;
      expect(await caught(run(h))).toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "The last provision of shop opened ports 80 and 443 of its server to everyone, opscrew/plan.yaml now asks for only Cloudflare's addresses, and a move doesn't change the old server's firewall. Nothing was changed.",
        hint: `Run \`opscrew provision\`, which changes the firewall. Then run \`opscrew retarget --to ${h.to}\` again.`,
      });
      expect(h.events.slice(mark)).toEqual([]);
      expect(h.handler.requests).toEqual([]);
    });
  },
);

/** Every file in the project, sorted. */
async function filesOf(root: string): Promise<string[]> {
  return (await readdir(root, { recursive: true })).sort();
}

describe.skipIf(!findExecutable("git"))(
  "opscrew retarget of a native LinuxGSM game with services on other servers (093, D7)",
  () => {
    it.each([
      ["hetzner", "armarserver", "db"],
      ["own", "mcserver", "mysql"],
    ] as const)(
      "%s, %s: stops right after reading the plan, naming the game's folder and the services to back up",
      async (host, game, service) => {
        const h = await moveHarness();
        await writeArtifact("plan", h.paths.files.plan, nativeServersPlan({ host, game }).plan);
        // With the deploy key here, a move would look at the server for other apps first.
        expect(await exists(h.paths.files.deployKey)).toBe(true);
        const mark = h.events.length;
        const files = await filesOf(h.root);

        const error = await caught(run(h, { to: host === "own" ? "hetzner" : "own" }));

        expect(error).toMatchObject({
          code: "PHASE_PRECONDITION",
          message:
            "OpsCrew can't move shop yet: it runs a LinuxGSM game whose services run on other servers. Nothing was changed.",
          hint: `To move it by hand, back up the game's folder /srv/gamesrv/shop on the app's server and ${service} on server data (\`opscrew snapshot\`) first. Moving a LinuxGSM game with services on other servers comes in a later version.`,
        });
        // No engine, provider or server call, no look for other apps, no approval, no file.
        expect(h.events.slice(mark)).toEqual([]);
        expect(h.look.inspections).toEqual([]);
        expect(h.handler.requests).toEqual([]);
        expect(await filesOf(h.root)).toEqual(files);
      },
    );

    it("lets a native game on one server past it, to the next refusal (no web process)", async () => {
      const h = await moveHarness();
      const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
      const { servers: _servers, network: _network, ...single } = plan;
      await writeArtifact(
        "plan",
        h.paths.files.plan,
        DeployPlanSchema.parse({
          ...single,
          services: plan.services.map(({ server: _s, ...s }) => s),
        }),
      );
      const error = await caught(run(h));
      expect(error.message).toBe(
        "opscrew retarget can't move an app without a web process yet: its switch and its window check the app's domain. Keep the app on its server, and say in an issue that you need the move.",
      );
    });
  },
);

describe("startMove: app.single (#623)", () => {
  it("refuses a move when app.single is set and explains how to go on", async () => {
    const deps = await createTestPhaseDeps();
    const { servers: _none, ...base } = splitPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map(({ server: _s, ...service }) => service),
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
    });
    const error = await startMove(deps, plan, {}).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("both sides run for some minutes"),
      hint: expect.stringContaining("take app.single out"),
    });
  });

  it("lets a move off a lost server past the app.single check", async () => {
    const deps = await createTestPhaseDeps();
    const { servers: _none, ...base } = splitPlan();
    const plan = DeployPlanSchema.parse({
      ...base,
      services: base.services.map(({ server: _s, ...service }) => service),
      app: { ...base.app, single: true },
      deploy: { ...base.deploy, strategy: "recreate" },
    });
    // Fails later because the test harness has no provisioned server address, NOT on app.single.
    const error = await startMove(deps, plan, { serverLost: "app" }).catch((e: unknown) => e);
    expect(String(error)).not.toContain("both sides run for some minutes");
  });
});
