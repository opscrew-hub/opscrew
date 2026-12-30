import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CommandResult, RemoteExec } from "@opscrew/contracts";
import { rootMainFile } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { describe, expect, it } from "vitest";
import { allocateNetwork, type NetworkLink } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { writePlanSidecar } from "../provision/plan-apply";
import { createTestPhaseDeps, ownPlan, testKeyMaker } from "../testing";
import { closedPortText, closedWireGuardPorts, monitoringClosedTo } from "./closed-ports";

const HASH = "ab".repeat(32);
const PORT = 51820;

/** The split plan (servers `app` and `data` on Hetzner) on its private network. */
function networkedPlan(deployment: Partial<DeployPlan["deployment"]> = {}): DeployPlan {
  const split = splitPlan();
  const { network } = allocateNetwork(split, {}, testKeyMaker());
  const plan = withNetwork(split, network);
  return { ...plan, deployment: { ...plan.deployment, ...deployment } };
}

/** No server may be asked. */
const unasked = async (): Promise<RemoteExec> => {
  throw new Error("no server should be read");
};

/** A checkout whose `main.tf` opens the port on `open`'s modules (`null`: no such file). */
async function checkout(plan: DeployPlan, open: readonly string[] | null, eol = "\n") {
  const deps = await createTestPhaseDeps();
  if (open !== null) {
    const file = join(deps.paths.root, rootMainFile(plan));
    await mkdir(dirname(file), { recursive: true });
    const lines = ["server", "server_data"].flatMap((module) => [
      `module "${module}" {`,
      '  source = "./modules/server"',
      ...(open.includes(module) ? [`  wireguard_port     = ${PORT}`] : []),
      "}",
      "",
    ]);
    await writeFile(file, lines.join(eol));
  }
  return deps;
}

/** Saves the infrastructure plan {@link HASH}, which opens the port on `open`'s modules. */
async function savePlan(
  deps: Awaited<ReturnType<typeof createTestPhaseDeps>>,
  open: readonly string[],
) {
  const { plansDir } = deps.paths.files;
  await mkdir(plansDir, { recursive: true });
  const call = (module: string) => ({
    expressions: open.includes(module) ? { wireguard_port: { constant_value: PORT } } : {},
  });
  await writePlanSidecar(deps.redactor, {
    planHash: HASH,
    planFile: join(plansDir, "applied.tfplan"),
    dir: "opscrew/infra",
    engine: { name: "tofu", version: "1.10.0", binary: "tofu" },
    createdAt: "2026-10-30T10:00:00.000Z",
    changes: [],
    counts: { create: 0, update: 0, delete: 0, replace: 0 },
    hasDestroy: false,
    policy: [],
    planJson: {
      configuration: {
        root_module: {
          module_calls: { server: call("server"), server_data: call("server_data") },
        },
      },
    },
  });
}

const APP = { server: "app", port: PORT };
const DATA = { server: "data", port: PORT };

describe("closedWireGuardPorts (#750)", () => {
  it("finds the servers whose infrastructure files don't open the port", async () => {
    const plan = networkedPlan();
    for (const eol of ["\n", "\r\n"]) {
      const none = await checkout(plan, [], eol);
      expect(await closedWireGuardPorts(none, plan, { remote: unasked })).toEqual([APP, DATA]);
      const one = await checkout(plan, ["server"], eol);
      expect(await closedWireGuardPorts(one, plan, { remote: unasked })).toEqual([DATA]);
      const both = await checkout(plan, ["server", "server_data"], eol);
      expect(await closedWireGuardPorts(both, plan, { remote: unasked })).toEqual([]);
    }
  });

  it("goes by the plan applied last, not by files a --plan-only run wrote", async () => {
    const plan = networkedPlan({ lastPlanHash: HASH });
    const written = await checkout(plan, ["server", "server_data"]);
    await savePlan(written, ["server"]);
    expect(await closedWireGuardPorts(written, plan, { remote: unasked })).toEqual([DATA]);

    const applied = await checkout(plan, []);
    await savePlan(applied, ["server", "server_data"]);
    expect(await closedWireGuardPorts(applied, plan, { remote: unasked })).toEqual([]);
  });

  it("claims nothing when nothing on this computer says, unless this run made the network", async () => {
    const plan = networkedPlan({ lastPlanHash: HASH });
    const deps = await checkout(plan, null);
    expect(await closedWireGuardPorts(deps, plan, { remote: unasked })).toEqual([]);
    expect(await closedWireGuardPorts(deps, plan, { remote: unasked, created: true })).toEqual([
      APP,
      DATA,
    ]);
  });

  it("takes a device's handshake, never another server's, as proof that the port is open", async () => {
    const plan = networkedPlan();
    const deps = await checkout(plan, []);
    const links: NetworkLink[] = [
      { from: "app", to: "laptop", kind: "device", up: false, handshakeAgeSeconds: 900 },
      { from: "data", to: "laptop", kind: "device", up: false },
      { from: "data", to: "app", kind: "server", up: true, handshakeAgeSeconds: 5 },
    ];
    expect(await closedWireGuardPorts(deps, plan, { links, remote: unasked })).toEqual([DATA]);
  });

  it("says nothing of the user's own server, which has no provider's firewall", async () => {
    const own = ownPlan({ access: "public", deployed: true });
    const facts = { app: { udpPortsInUse: [], wireguardInterfaces: [] } };
    const plan = withNetwork(own, allocateNetwork(own, facts, testKeyMaker()).network);
    const deps = await checkout(plan, []);
    expect(await closedWireGuardPorts(deps, plan, { remote: unasked, created: true })).toEqual([]);
  });

  it("names a server OpsCrew created and set up as the user's own, by its creator's firewall", async () => {
    const base = ownPlan({ access: "public", deployed: true });
    const facts = { app: { udpPortsInUse: [], wireguardInterfaces: [] } };
    const creators = CLOUD_PROVIDERS.filter(({ id }) => setsUpByHostPlan(id));
    expect(creators.length).toBeGreaterThan(0);
    for (const { id: provider } of creators) {
      const own = {
        ...base,
        target: { ...base.target, created: { provider, serverType: "any" } },
      } as unknown as DeployPlan;
      const plan = withNetwork(own, allocateNetwork(own, facts, testKeyMaker()).network);
      const closed = await checkout(plan, []);
      expect(await closedWireGuardPorts(closed, plan, { remote: unasked })).toEqual([APP]);
      const open = await checkout(plan, ["server"]);
      expect(await closedWireGuardPorts(open, plan, { remote: unasked })).toEqual([]);
    }
  });

  it("reads the firewall's own record where the firewall runs on the server", async () => {
    const base = networkedPlan({ lastPlanHash: HASH });
    // Kamatera has no cloud firewall, and opening the port there is no infrastructure change: the
    // last plan can still lack a port the server lets in.
    const plan = {
      ...base,
      servers: [],
      target: { ...base.target, provider: "kamatera" },
      network: { ...base.network, members: base.network?.members.filter((m) => m.name === "app") },
    } as unknown as DeployPlan;
    const deps = await checkout(plan, []);
    await savePlan(deps, []);
    const record = (wireguardPort?: number) =>
      `present\n${JSON.stringify({
        schemaVersion: 1,
        ssh: ["203.0.113.7/32"],
        web: ["0.0.0.0/0"],
        ...(wireguardPort === undefined ? {} : { wireguardPort }),
      })}\n`;
    // The first command asks how the login becomes root, the second reads the record.
    const server = (answer: Partial<CommandResult>) => {
      let commands = 0;
      return async (): Promise<RemoteExec> => ({
        host: "203.0.113.10",
        run: async () => {
          commands += 1;
          return commands === 1
            ? { exitCode: 0, stdout: "root\n", stderr: "" }
            : { exitCode: 0, stdout: "", stderr: "", ...answer };
        },
      });
    };
    const read = (remote: () => Promise<RemoteExec>) =>
      closedWireGuardPorts(deps, plan, { remote });
    expect(await read(server({ stdout: record(PORT) }))).toEqual([]);
    expect(await read(server({ stdout: record() }))).toEqual([APP]);
    // Without a record, its firewall is still the one the applied plan made at the first boot.
    expect(await read(server({ stdout: "absent\n" }))).toEqual([APP]);
    // A server that can't be read proves nothing.
    expect(await read(server({ exitCode: 255 }))).toEqual([]);
    expect(await read(unasked)).toEqual([]);
  });

  it("a monitoring server OpsCrew created lets in only its owner's network", () => {
    const owner = networkedPlan();
    const at = (port: number) =>
      ({ network: { members: [{ name: "app", port }] } }) as unknown as DeployPlan;
    expect(monitoringClosedTo(at(PORT + 1), owner, "app")).toBe(true);
    expect(monitoringClosedTo(at(PORT), owner, "app")).toBe(false);
    // The user's own server has no firewall of OpsCrew's in front of it.
    const own = ownPlan({ access: "public", deployed: true });
    expect(monitoringClosedTo(at(PORT + 1), own, "app")).toBe(false);
  });

  it("names each server with its port and the exact command", () => {
    expect(closedPortText([APP], "")).toBe(
      "The firewall OpsCrew made doesn't let the private network's port in yet (UDP 51820 on server app), so no device connects there: run `opscrew provision`, which shows the plan that opens it, before turning the tunnel on.",
    );
    const both = closedPortText([APP, DATA], " --env staging");
    expect(both).toContain("ports in yet (UDP 51820 on server app and UDP 51820 on server data)");
    expect(both).toContain("`opscrew provision --env staging`");
  });
});
