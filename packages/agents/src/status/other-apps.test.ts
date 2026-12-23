import { rm } from "node:fs/promises";
import type { HostFacts } from "@opscrew/connector-ssh-host";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { inventoryPlan, secondAppProject } from "../provision/__fixtures__/second-app";
import { secondAppPortsStep } from "../provision/own";
import { readOwnServer, recordOwnServer } from "../shared";
import { exportFacts } from "../shares/facts";
import {
  createdServerFacts,
  ED25519_FINGERPRINT,
  FakeGitHub,
  freshFacts,
  SERVER_IPV4,
  secondAppRecord,
  sharedServerProject,
  testPlan,
} from "../testing";
import { addOnDemandCopies } from "../testing/on-demand";
import { otherAppsLines, removedAppPortsLines, secondAppPortsLines } from "./other-apps";
import { componentStatusReport } from "./run";

/** The first app's deps and plan, with a server whose inspection reports `facts` (or throws). */
async function firstApp(facts?: HostFacts | Error) {
  const project = await sharedServerProject();
  const deps = { ...project.deps, paths: project.first };
  const plan = await readArtifact("plan", project.first.files.plan);
  const services = {
    inspect: async (_remote: RemoteExec) => {
      if (facts instanceof Error) throw facts;
      return facts ?? createdServerFacts();
    },
  };
  const said = (lines: string[]) =>
    [...lines, deps.reporter.text(), JSON.stringify(deps.audit.entries)].join("\n");
  return { project, deps, plan, services, said };
}

describe("otherAppsLines", () => {
  it("names each app from another repository, its data kept, and a record OpsCrew can't read", async () => {
    const facts = createdServerFacts([
      secondAppRecord(),
      secondAppRecord({ app: "archive", state: "data-kept" }),
    ]);
    facts.apps.push({ name: "ledger", record: null });
    const t = await firstApp(facts);
    const lines = await otherAppsLines(t.deps, t.plan, t.services);
    expect(lines).toEqual([
      "Also on this server: inventory (github.com/example/inventory), archive (github.com/example/archive, only its data kept) and ledger (an app whose record OpsCrew can't read).",
    ]);
    expect(t.said(lines)).not.toContain(SERVER_IPV4);
    expect(t.said(lines)).not.toContain(t.project.firstKey);
  });

  it("says nothing when the server holds no other app", async () => {
    const t = await firstApp();
    expect(await otherAppsLines(t.deps, t.plan, t.services)).toEqual([]);
  });

  it("says nothing when OpsCrew couldn't look", async () => {
    const t = await firstApp(new Error(`ssh: connect to host ${SERVER_IPV4}`));
    const lines = await otherAppsLines(t.deps, t.plan, t.services);
    expect(lines).toEqual([]);
    expect(t.said(lines)).not.toContain(SERVER_IPV4);

    const partial = await firstApp(freshFacts({ user: "deploy", privilege: "none" }));
    expect(await otherAppsLines(partial.deps, partial.plan, partial.services)).toEqual([]);
  });
});

describe("componentStatusReport of the first app", () => {
  it("lists the apps from other repositories on its server after its components", async () => {
    const plan = DeployPlanSchema.parse({
      ...testPlan({ deployed: true, domain: "shop.example.com" }),
      deployment: {
        ...testPlan({ deployed: true }).deployment,
        firstDeployAt: "2026-10-10T09:00:00.000Z",
      },
    });
    const project = await sharedServerProject({ plan });
    const deps = { ...project.deps, paths: project.first };
    const remote = (host: string): RemoteExec => ({
      host,
      run: async (): Promise<CommandResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const inspect = async () => createdServerFacts([secondAppRecord()]);
    const report = await componentStatusReport(deps, plan, {
      services: { remote, github: new FakeGitHub(), deploys: null, otherApps: { inspect } },
    });
    expect(report.lines).toContain(
      "Also on this server: inventory (github.com/example/inventory).",
    );
    const said = [...report.lines, deps.reporter.text(), JSON.stringify(deps.audit.entries)];
    expect(said.join("\n")).not.toContain(SERVER_IPV4);
    expect(said.join("\n")).not.toContain(project.firstKey);
  });
});

/** The second app `inventory`, a native game's public ports 2466/udp and 2467/udp in its plan. */
function inventoryWithPorts(): DeployPlan {
  const base = inventoryPlan();
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: [
        { port: 2466, protocol: "udp" },
        { port: 2467, protocol: "udp" },
      ],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
  });
}

describe("a second app's ports in its first app's firewall (094 T9412, FR-9428)", () => {
  it("says they aren't open there until the first app's plan lists them in target.sharedPorts", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    const step = `in the folder of "shop" (${s.shared.ref.root}), run \`opscrew design\`, then \`opscrew provision\``;
    expect(await secondAppPortsLines(s.deps, plan)).toEqual([
      `2466/udp and 2467/udp aren't open in the firewall of "shop"'s server yet: ${step}: its plan then lists 2466/udp and 2467/udp in target.sharedPorts, and the firewall opens them.`,
    ]);
    const first = await readArtifact("plan", s.shared.first.files.plan);
    // Web copies on demand in the first app's plan stop no status of the second (100, T10016).
    await addOnDemandCopies(s.shared.first.files.plan);
    expect(await secondAppPortsLines(s.deps, plan)).toHaveLength(1);
    const listing = async (ports: number[]) =>
      writeArtifact("plan", s.shared.first.files.plan, {
        ...first,
        target: {
          ...first.target,
          sharedPorts: ports.map((port) => ({ app: "inventory", port, protocol: "udp" })),
        },
      } as DeployPlan);
    await listing([2466]);
    expect(await secondAppPortsLines(s.deps, plan)).toEqual([
      `2467/udp isn't open in the firewall of "shop"'s server yet: ${step}: its plan then lists 2467/udp in target.sharedPorts, and the firewall opens it.`,
    ]);
    await listing([2466, 2467]);
    expect(await secondAppPortsLines(s.deps, plan)).toEqual([]);
    // An app with no public ports, and the first app itself, have nothing to say.
    expect(await secondAppPortsLines(s.deps, inventoryPlan())).toEqual([]);
    expect(await secondAppPortsLines(s.deps, first)).toEqual([]);
  });

  it("says after the app's removal which of its ports the first app's plan still opens, and what closes them", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    // The first app's plan lists none of them: nothing is open.
    expect(await removedAppPortsLines(s.deps, plan)).toEqual([]);
    const first = await readArtifact("plan", s.shared.first.files.plan);
    const listing = async (ports: number[]) =>
      writeArtifact("plan", s.shared.first.files.plan, {
        ...first,
        target: {
          ...first.target,
          sharedPorts: ports.map((port) => ({ app: "inventory", port, protocol: "udp" })),
        },
      } as DeployPlan);
    await listing([2466]);
    expect(await removedAppPortsLines(s.deps, plan)).toEqual([
      `2466/udp is still open in the firewall of "shop"'s server, though nothing of this app answers there. To close it, in the folder of "shop" (${s.shared.ref.root}), run \`opscrew design\`, then \`opscrew provision\`.`,
    ]);
    await listing([2466, 2467]);
    expect(await removedAppPortsLines(s.deps, plan)).toEqual([
      `2466/udp and 2467/udp are still open in the firewall of "shop"'s server, though nothing of this app answers there. To close them, in the folder of "shop" (${s.shared.ref.root}), run \`opscrew design\`, then \`opscrew provision\`.`,
    ]);
    // An app with no public ports, and the first app itself, leave nothing open.
    expect(await removedAppPortsLines(s.deps, inventoryPlan())).toEqual([]);
    expect(await removedAppPortsLines(s.deps, first)).toEqual([]);
    // Without the first app's folder on this computer, the ports may be open.
    await rm(s.shared.ref.root, { recursive: true, force: true });
    expect(await removedAppPortsLines(s.deps, plan)).toEqual([
      'The firewall of "shop"\'s server may still let 2466/udp and 2467/udp in. To close them, in the folder of "shop", run `opscrew design`, then `opscrew provision`.',
    ]);
  });

  it("ends the second app's provision with the first app's next step, naming the ports", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    const first = { plan: await readArtifact("plan", s.shared.first.files.plan) };
    expect(await secondAppPortsStep(s.deps, plan, first)).toEqual([
      `Next: in the folder of "shop" (${s.shared.ref.root}), run \`opscrew design\`, then \`opscrew provision\`: its plan then lists 2466/udp and 2467/udp in target.sharedPorts, and the firewall opens them. Until then, the cloud firewall keeps them closed.`,
    ]);
    expect(await secondAppPortsStep(s.deps, plan, undefined)).toEqual([]);
    expect(await secondAppPortsStep(s.deps, inventoryPlan(), first)).toEqual([]);
  });

  it("names the first app's project, never a folder, for an app that has the server's facts (095)", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    const facts = await exportFacts({ ...s.shared.deps, paths: s.shared.first });
    const own = await readOwnServer(s.deps.paths);
    if (own === undefined) throw new Error("the second app has no login");
    const having = (sharedPorts: { app: string; port: number; protocol: "udp" }[]) =>
      recordOwnServer(s.deps.paths, {
        ...own,
        hostKey: ED25519_FINGERPRINT,
        shares: {
          facts: {
            ...facts,
            plan: { ...facts.plan, target: { ...facts.plan.target, sharedPorts } } as DeployPlan,
          },
        },
        joined: true,
      });
    await having([{ app: "inventory", port: 2466, protocol: "udp" }]);
    const step =
      'in the project of "shop", run `opscrew design`, then `opscrew provision`: its plan then lists 2466/udp and 2467/udp in target.sharedPorts, and the firewall opens them';
    expect(await secondAppPortsStep(s.deps, plan, { plan: facts.plan })).toEqual([
      `Next: ${step}. Until then, the cloud firewall keeps them closed. Skip this when that plan already lists them.`,
    ]);
    // The facts hold the first app's plan as it was exported, so they only say what they list.
    expect(await secondAppPortsLines(s.deps, plan)).toEqual([
      `The facts this app has of "shop"'s server don't list 2467/udp in target.sharedPorts. If its firewall doesn't let it in yet: in the project of "shop", run \`opscrew design\`, then \`opscrew provision\`: its plan then lists 2467/udp in target.sharedPorts, and the firewall opens it.`,
    ]);
    expect(await removedAppPortsLines(s.deps, plan)).toEqual([
      'The firewall of "shop"\'s server may still let 2466/udp and 2467/udp in. To close them, in the folder of "shop", run `opscrew design`, then `opscrew provision`.',
    ]);
    await having([2466, 2467].map((port) => ({ app: "inventory", port, protocol: "udp" })));
    expect(await secondAppPortsLines(s.deps, plan)).toEqual([]);
  });
});

/** Status options that read nothing from GitHub. */
const offline = () => ({ services: { github: new FakeGitHub(), deploys: null } });

describe("componentStatusReport of a second app (094 T9412, FR-9428)", () => {
  it("says which ports aren't open in the firewall yet, in a block of its own after the other apps' line", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    const [line] = await secondAppPortsLines(s.deps, plan);
    expect(line).toContain("2466/udp and 2467/udp aren't open in the firewall");
    const report = await componentStatusReport(s.deps, plan, offline());
    const at = report.lines.indexOf(line as string);
    expect(at).toBeGreaterThan(0);
    expect(report.lines[at - 1]).toBe("");
    // Once the first app's plan lists the ports, the report is the same without that block.
    const first = await readArtifact("plan", s.shared.first.files.plan);
    await writeArtifact("plan", s.shared.first.files.plan, {
      ...first,
      target: {
        ...first.target,
        sharedPorts: [2466, 2467].map((port) => ({ app: "inventory", port, protocol: "udp" })),
      },
    } as DeployPlan);
    const listed = await componentStatusReport(s.deps, plan, offline());
    expect(listed.lines).toEqual([...report.lines.slice(0, at - 1), ...report.lines.slice(at + 1)]);
  });

  it("says nothing of it for an app that shares no server", async () => {
    const s = await secondAppProject();
    const plan = inventoryWithPorts();
    const { shares: _shares, ...target } = plan.target as DeployPlan["target"] & {
      shares?: unknown;
    };
    const alone = DeployPlanSchema.parse({ ...plan, target });
    expect(await secondAppPortsLines(s.deps, alone)).toEqual([]);
    const report = await componentStatusReport(s.deps, alone, offline());
    expect(report.lines.join("\n")).not.toContain("open in the firewall of");
    expect(report.lines.join("\n")).not.toContain("target.sharedPorts");
  });
});
