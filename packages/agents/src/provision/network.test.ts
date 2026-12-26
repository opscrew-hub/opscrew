import {
  type HostFacts,
  HostFactsSchema,
  networkFileHashes,
  networkFilterFileHashes,
  networkUfwRules,
} from "@opscrew/connector-ssh-host";
import { describe, expect, it } from "vitest";
import { allocateNetwork, networkPlanInputs, networkSteps, serverNetworkInputs } from "../network";
import { splitPlan, withNetwork } from "../network/__fixtures__/plans";
import { updateServerAddresses } from "../shared/server-record";
import {
  createProject,
  createTestPhaseDeps,
  DEPLOYED_AT,
  FakeHostServer,
  freshFacts,
  OWN_IPV4,
  SERVER_IPV4,
  testKeyMaker,
} from "../testing";
import { type NetworkServer, networkInPlace } from "./network";

const RUN = { command: "opscrew provision", phase: "provision" } as const;

describe("networkInPlace", () => {
  it("is true only when each server has its part of the network as planned", async () => {
    const base = splitPlan();
    const { network, privateKeys } = allocateNetwork(base, {}, testKeyMaker("place"));
    const plan = {
      ...withNetwork(base, network),
      deployment: { ...base.deployment, lastApplyAt: DEPLOYED_AT },
    };
    const deps = await createTestPhaseDeps({ root: (await createProject(plan)).root });
    await updateServerAddresses(deps.paths, (current) => ({
      ...current,
      deployment: { ipv4: SERVER_IPV4 },
      servers: { data: { ipv4: OWN_IPV4 } },
    }));
    const { endpoints } = await networkPlanInputs(deps, plan);
    const host = new FakeHostServer();
    const fresh = HostFactsSchema.parse(freshFacts());
    const { published, localPorts } = serverNetworkInputs(plan, "data", true);
    const steps = networkSteps(plan, "data", {
      endpoints,
      wireguardInterfaces: fresh.wireguardInterfaces,
      published,
      sshPort: 22,
    });
    const wanted = { ...steps.network, localPorts };
    const files = networkFileHashes(wanted);
    const filter = networkFilterFileHashes(steps.filter);
    const applied: HostFacts = {
      ...fresh,
      webFilter: { ...fresh.webFilter, backend: "iptables" },
      firewall: { ...fresh.firewall, ufw: "active", ufwRules: networkUfwRules(wanted) },
      network: {
        dropIn: files.dropIn,
        interfaces: [
          {
            name: wanted.interface,
            config: files.config,
            publicKey: wanted.publicKey,
            enabled: true,
            active: true,
            addresses: [wanted.address],
            peers: wanted.peers.map((peer) => peer.publicKey),
          },
        ],
        filterUnit: filter.unit,
        filters: [
          {
            name: wanted.interface,
            script: filter.script,
            dropIn: filter.dropIn,
            enabled: true,
            active: true,
            jump: true,
            rules: steps.filter.rules,
          },
        ],
      },
    };
    const data = (facts: HostFacts): NetworkServer => ({
      name: "data",
      remote: { host: "data", run: async () => ({ exitCode: 1, stdout: "", stderr: "" }) },
      facts,
      apply: host.apply,
      verifyLogin: async () => true,
      sshPort: 22,
      alone: true,
    });
    expect(Object.keys(privateKeys)).toContain("data");
    expect(await networkInPlace(deps, { plan, ...RUN }, [data(applied)])).toBe(true);
    expect(await networkInPlace(deps, { plan, ...RUN }, [data(applied), data(fresh)])).toBe(false);
  });
});
