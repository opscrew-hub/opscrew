import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { adminPageLines } from "./admin-pages";

const adminPorts = [
  { name: "dashboard", port: 8080 },
  { name: "metrics", port: 9090 },
];

/** A network on which `devices` are granted the dashboard. */
const network = (...devices: string[]) =>
  ({
    grants: devices.map((device) => ({ device, service: "dashboard", access: "admin" })),
  }) as unknown as DeployPlan["network"];

describe("adminPageLines (feature 120)", () => {
  it("says who may open each page, and how to let a device open a closed one", () => {
    expect(adminPageLines({ adminPorts, network: network("laptop") }, " --env staging")).toEqual([
      "The admin page dashboard (TCP port 8080) is open over the private network to device laptop, and to nobody else. Its login is the app's own, not one from OpsCrew.",
      "The admin page metrics (TCP port 9090) is closed to everyone. `opscrew vpn grant <device> metrics --env staging` lets one device open it over the private network.",
    ]);
    expect(adminPageLines({ adminPorts, network: network("laptop", "phone") }, "")[0]).toContain(
      "to devices laptop and phone, and to nobody else",
    );
  });

  it("says nothing without a page", () => {
    expect(adminPageLines({}, "")).toEqual([]);
  });
});
