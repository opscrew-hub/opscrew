import type { HostFacts } from "@opscrew/connector-ssh-host";
import { OpsCrewError } from "@opscrew/core";
import { networkInterface } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { APP_HOST, DATA_HOST, splitWorld } from "../status/__fixtures__/split";
import { freshFacts } from "../testing";
import { missingLoadedPresharedPeers, networkPlanStep } from "./apply";
import { presharedPairKey, wireGuardPresharedKey } from "./keys";

function factsWithPsk(
  iface: string,
  selfPublicKey: string,
  peerPublicKeys: readonly string[],
  presharedPeers: readonly string[],
): HostFacts {
  return {
    ...freshFacts({ user: "deploy", privilege: "docker" }),
    network: {
      dropIn: null,
      interfaces: [
        {
          name: iface,
          config: "abc",
          publicKey: selfPublicKey,
          enabled: true,
          active: true,
          addresses: ["10.200.4.1/24"],
          peers: [...peerPublicKeys],
          presharedPeers: [...presharedPeers],
        },
      ],
      filterUnit: null,
      filters: [],
    },
  };
}

describe("networkPlanStep preshared-key loss prevention (#196 review finding 1)", () => {
  it("refuses with PHASE_PRECONDITION when server facts report loaded presharedPeers but this computer lacks those keys", async () => {
    const world = await splitWorld();
    const { plan, deps } = world;
    const appMember = plan.network?.members.find((m) => m.name === "app");
    const dataMember = plan.network?.members.find((m) => m.name === "data");
    if (!appMember || !dataMember) throw new Error("expected app and data members");

    const iface = networkInterface(appMember);
    const facts = factsWithPsk(
      iface,
      appMember.publicKey,
      [dataMember.publicKey],
      [dataMember.publicKey],
    );

    expect(missingLoadedPresharedPeers(plan, "app", facts, {})).toEqual(["data"]);

    let caught: unknown;
    try {
      networkPlanStep(
        deps,
        plan,
        {
          name: "app",
          facts,
          remote: world.remote(APP_HOST),
          apply: async () => ({ applied: [], skipped: [] }),
          verifyLogin: async () => true,
          sshPort: 22,
          alone: true,
        },
        {
          endpoints: { app: APP_HOST, data: DATA_HOST },
          keys: {},
          presharedKeys: {},
        },
        { command: "opscrew provision", phase: "provision" },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(OpsCrewError);
    expect((caught as OpsCrewError).code).toBe("PHASE_PRECONDITION");
    expect((caught as OpsCrewError).message).toContain("already has WireGuard preshared keys");
    expect((caught as OpsCrewError).message).toContain("data");
    expect((caught as OpsCrewError).hint).toContain("opscrew secrets restore");
    expect((caught as OpsCrewError).hint).toContain("opscrew rotate network");

    // Once the local preshared key for `data` is present, planning succeeds without error.
    const psk = wireGuardPresharedKey();
    const step = networkPlanStep(
      deps,
      plan,
      {
        name: "app",
        facts,
        remote: world.remote(APP_HOST),
        apply: async () => ({ applied: [], skipped: [] }),
        verifyLogin: async () => true,
        sshPort: 22,
        alone: true,
      },
      {
        endpoints: { app: APP_HOST, data: DATA_HOST },
        keys: {},
        presharedKeys: { [presharedPairKey("app", "data")]: psk },
      },
      { command: "opscrew provision", phase: "provision" },
    );
    expect(step.server).toBe("server app");
    const secrets = await step.secrets?.(step.plan.steps);
    expect(secrets?.wireguardPresharedKeys).toEqual({ data: psk });
  });
});
