import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { allocateNetwork } from "../network";
import { withNetwork } from "../network/__fixtures__/plans";
import { DEPLOYED_AT, testKeyMaker, testKeyPair, testPlan } from "../testing";
import { databaseAccessHint } from "./hint";

/** A deployed app with Postgres, and the devices on its network. */
function withDevices(...names: string[]): DeployPlan {
  const { network: _none, ...plan } = testPlan({ deployed: true });
  const { network } = allocateNetwork(plan, {}, testKeyMaker("server"));
  const prefix = network.range.split(".").slice(0, 3).join(".");
  const devices = names.map((name, i) => ({
    name,
    address: `${prefix}.${100 + i}`,
    publicKey: testKeyPair(name).publicKey,
    addedAt: DEPLOYED_AT,
  }));
  return withNetwork(plan, { ...network, devices });
}

describe("the status hint on reading a database (#736)", () => {
  it("names the service and both commands in full while no device is on the network", () => {
    const hint = databaseAccessHint(testPlan({ deployed: true }), " --env staging");
    expect(hint).toContain("Reading the data in db (PostgreSQL): no device has a login yet.");
    expect(hint).toContain("`npx opscrew vpn add laptop --this-computer --env staging`");
    expect(hint).toContain("`npx opscrew vpn grant laptop db --env staging --login-file`");
  });

  it("names the devices that are there, and gives only the grant", () => {
    const hint = databaseAccessHint(withDevices("desk", "phone"), "");
    expect(hint).toContain("(desk and phone)");
    expect(hint).toContain("`npx opscrew vpn grant desk db --login-file`");
    expect(hint).not.toContain("vpn add");
  });

  it("says nothing before the first deploy", () => {
    expect(databaseAccessHint(testPlan(), "")).toBeUndefined();
  });
});
