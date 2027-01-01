import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { secondAppPortsStep, secondAppWebStep } from "../provision/own";
import { readOwnServer, recordOwnServer } from "../shared";
import { botPlan } from "../shares/__fixtures__/first-apps";
import { exportFacts } from "../shares/facts";
import { siteWebPorts } from "../shares/web-ports";
import {
  createdServerFacts,
  ED25519_FINGERPRINT,
  FakeGitHub,
  freshFacts,
  provisioned,
  SERVER_IPV4,
  secondAppRecord,
  sharedServerProject,
  testPlan,
} from "../testing";
import { addOnDemandCopies } from "../testing/on-demand";
import {
  otherAppsLines,
  removedAppPortsLines,
  removedSiteLines,
  secondAppPortsLines,
} from "./other-apps";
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

describe("a second app's site beside a first app without one (108)", () => {
  /**
   * The site `inventory` beside `shop`, a bot, whose plan holds the web ports to Cloudflare when
   * `planned`, and whose server's firewall does when `applied`.
   */
  async function besideBot() {
    const s = await secondAppProject();
    const write = (planned: boolean, applied = planned) => {
      const plan = botPlan();
      const target = { ...plan.target, ...(planned ? { sharedWeb: "cloudflare" } : {}) };
      return writeArtifact(
        "plan",
        s.shared.first.files.plan,
        provisioned({ ...plan, target } as DeployPlan, applied ? "cloudflare" : "any"),
      );
    };
    await write(false);
    return { s, write, first: async () => readArtifact("plan", s.shared.first.files.plan) };
  }
  const step =
    "run `opscrew design`, then `opscrew provision`: its plan then has target.sharedWeb: cloudflare, and the firewall lets only Cloudflare's addresses reach ports 80 and 443";
  const opening =
    "run `opscrew design`, then `opscrew provision`: its plan then has no target.sharedWeb, and the firewall lets everyone reach ports 80 and 443";
  /** `plan` served with DNS only. */
  const dnsOnly = (plan: DeployPlan) =>
    DeployPlanSchema.parse({
      ...plan,
      dns: { ...plan.dns, proxied: false },
      security: { ...plan.security, httpAllowedFrom: "any" },
    });
  /** `plan` once its first deploy ran. */
  const deployed = (plan: DeployPlan) =>
    ({
      ...plan,
      deployment: { ...plan.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
    }) as DeployPlan;

  it("behind Cloudflare: provision and status name the step until the firewall has it (FR-10805)", async () => {
    const { s, write, first } = await besideBot();
    const plan = inventoryPlan();
    const next = async (of = plan) => secondAppWebStep(s.deps, of, { plan: await first() });
    const status = async () => (await componentStatusReport(s.deps, plan, offline())).lines;
    const folder = `n the folder of "shop" (${s.shared.ref.root}), `;
    const past = `This site can also be reached past Cloudflare's proxy: the firewall of "shop"'s server lets everyone reach ports 80 and 443.`;
    expect(await next()).toEqual([
      `Next: i${folder}${step}. Take this step before this site's first deploy. Until then, everyone can also reach this site past Cloudflare's proxy.`,
    ]);
    expect((await next(deployed(plan))).join()).not.toContain("first deploy");
    expect(await status()).toContain(`${past} I${folder}${step}.`);

    // The first app's design alone changes no firewall.
    await write(true, false);
    const apply =
      "run `opscrew provision`: its plan already has target.sharedWeb: cloudflare, and the firewall then lets only Cloudflare's addresses reach ports 80 and 443";
    expect(await next()).toEqual([
      `Next: i${folder}${apply}. Take this step before this site's first deploy. Until then, everyone can also reach this site past Cloudflare's proxy.`,
    ]);
    expect(await status()).toContain(`${past} I${folder}${apply}.`);

    await write(true);
    expect(await next()).toEqual([]);
    expect((await status()).join("\n")).not.toContain("past Cloudflare's proxy");
  });

  it("not behind Cloudflare: provision and status say that a leftover target.sharedWeb keeps visitors away (FR-10807)", async () => {
    const { s, write, first } = await besideBot();
    const plan = dnsOnly(inventoryPlan());
    const next = async () => secondAppWebStep(s.deps, plan, { plan: await first() });
    const status = async () => (await componentStatusReport(s.deps, plan, offline())).lines;
    expect(await next()).toEqual([]);
    expect((await status()).join("\n")).not.toContain("can't be reached");

    await write(true);
    const folder = `n the folder of "shop" (${s.shared.ref.root}), `;
    expect(await next()).toEqual([
      `Next: i${folder}${opening}. Take this step before this site's first deploy. Until then, this site can't be reached.`,
    ]);
    expect(await status()).toContain(
      `This site can't be reached: the firewall of "shop"'s server lets only Cloudflare's addresses reach ports 80 and 443, and this site isn't behind Cloudflare's proxy. I${folder}${opening}.`,
    );
  });

  it("status goes on when the first app's plan can't be read, and says so (108)", async () => {
    const { s } = await besideBot();
    await writeFile(s.shared.first.files.plan, "schemaVersion: 1\napp: [\n");
    const { lines } = await componentStatusReport(s.deps, inventoryPlan(), offline());
    expect(lines.join("\n")).toContain(`OpsCrew couldn't read the plan of "shop"`);
    // The same for an app's public ports.
    expect(await secondAppPortsLines(s.deps, inventoryWithPorts())).toEqual([
      `OpsCrew couldn't read the plan of "shop", so it doesn't know whether the firewall of its server lets 2466/udp and 2467/udp in.`,
    ]);
    await rm(s.shared.ref.root, { recursive: true, force: true });
    expect(await secondAppPortsLines(s.deps, inventoryWithPorts())).toEqual([
      `The folder of "shop" isn't on this computer, so OpsCrew can't read in its plan whether the firewall of its server lets 2466/udp and 2467/udp in.`,
    ]);
  });

  it("with the server's facts, the last line says when to skip the step (095)", async () => {
    const { s, write } = await besideBot();
    const own = await readOwnServer(s.deps.paths);
    if (own === undefined) throw new Error("the second app has no login");
    const having = async () => {
      const facts = await exportFacts({ ...s.shared.deps, paths: s.shared.first });
      await recordOwnServer(s.deps.paths, {
        ...own,
        hostKey: ED25519_FINGERPRINT,
        shares: { facts },
        joined: true,
      });
      return facts;
    };
    const facts = await having();
    const skip = "Skip this if it was done after the server's facts were exported.";
    const [line] = await secondAppWebStep(s.deps, inventoryPlan(), { plan: facts.plan });
    expect(line).toContain(`Next: in the project of "shop", ${step}.`);
    expect(line).toContain(skip);
    const left = async () =>
      removedSiteLines(
        s.deps,
        inventoryPlan(),
        createdServerFacts([secondAppRecord()]),
        (await readOwnServer(s.deps.paths))?.shares,
      );
    expect((await left()).join()).toContain(
      `The plan of "shop" may still let only Cloudflare's addresses reach ports 80 and 443`,
    );
    await write(true);
    const limited = await having();
    expect((await siteWebPorts(s.deps, inventoryPlan()))?.notice).toBeUndefined();
    const [cut] = await secondAppWebStep(s.deps, dnsOnly(inventoryPlan()), { plan: limited.plan });
    expect(cut).toContain(`Next: in the project of "shop", ${opening}.`);
    expect(cut).toContain(skip);
  });

  it("says it may still limit them when the first app's folder isn't here, as in CI (#783)", async () => {
    const { s } = await besideBot();
    const ref = { ...s.shared.ref, root: join(tmpdir(), "opscrew-no-such-folder", "shop") };
    const left = (plan = inventoryPlan()) =>
      removedSiteLines(s.deps, plan, createdServerFacts([secondAppRecord()]), ref);
    expect(await left()).toEqual([
      "The plan of \"shop\" may still let only Cloudflare's addresses reach ports 80 and 443 (target.sharedWeb), which no website there needs now. A later website there that isn't behind Cloudflare's proxy can't be reached until you open them to everyone again: in the project of \"shop\", run `opscrew design`, then `opscrew provision`.",
    ]);
    expect(await left(dnsOnly(inventoryPlan()))).toEqual([]);
  });

  it("says after the last such site left what the first app's plan still limits (FR-10807)", async () => {
    const { s, write } = await besideBot();
    const left = (records = [secondAppRecord()], plan = inventoryPlan()) =>
      removedSiteLines(s.deps, plan, createdServerFacts(records), s.shared.ref);
    // The step was never taken: nothing is limited.
    expect(await left()).toEqual([]);
    await write(true);
    expect(await left()).toEqual([
      `The plan of "shop" still lets only Cloudflare's addresses reach ports 80 and 443 (target.sharedWeb), which no website there needs now. A later website there that isn't behind Cloudflare's proxy can't be reached until you open them to everyone again: in the folder of "shop" (${s.shared.ref.root}), run \`opscrew design\`, then \`opscrew provision\`.`,
    ]);
    // Another site behind the proxy needs it, and a site with DNS only never did.
    expect(await left([secondAppRecord(), secondAppRecord({ app: "wiki" })])).toEqual([]);
    expect(await left([secondAppRecord()], dnsOnly(inventoryPlan()))).toEqual([]);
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
