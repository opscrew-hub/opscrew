import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { adminPageApprovalNotes, adminPageLines } from "./admin-pages";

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
    expect(adminPageApprovalNotes({})).toEqual([]);
  });

  it("describes public admin pages in design summary and approval notes (wave 2, FR-12008)", () => {
    const publicPages: DeployPlan["adminPorts"] = [
      {
        name: "dashboard",
        port: 8080,
        public: {
          hostname: "admin.example.com",
          cloudflareAccess: { allowedEmails: ["ops@example.com"] },
        },
      },
      {
        name: "metrics",
        port: 9090,
        public: {
          hostname: "metrics.example.com",
          allowedCidrs: ["203.0.113.10/32"],
        },
      },
    ];
    expect(adminPageLines({ adminPorts: publicPages, network: network("laptop") }, "")).toEqual([
      "The admin page dashboard (TCP port 8080) is public over HTTPS at https://admin.example.com, behind Cloudflare Access (ops@example.com); TCP port 8080 stays closed to the internet. Over the private network, device laptop may also open it. Its login is the app's own, not one from OpsCrew.",
      "The admin page metrics (TCP port 9090) is public over HTTPS at https://metrics.example.com, limited to 203.0.113.10/32; TCP port 9090 stays closed to the internet. Its login is the app's own, not one from OpsCrew.",
    ]);
    expect(adminPageApprovalNotes({ adminPorts: publicPages })).toEqual([
      'Admin page "dashboard" (TCP port 8080): exposed publicly over HTTPS at https://admin.example.com behind Cloudflare Access (ops@example.com). TCP port 8080 stays closed to the internet. Its login is the app\'s own, not one from OpsCrew.',
      'Admin page "metrics" (TCP port 9090): exposed publicly over HTTPS at https://metrics.example.com limited to 203.0.113.10/32. TCP port 9090 stays closed to the internet. Its login is the app\'s own, not one from OpsCrew.',
    ]);
  });
});
