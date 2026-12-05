import { describe, expect, it } from "vitest";
import { testPlan } from "../testing";
import { verifyHosts } from "./checks";

describe("opscrew verify checks a domain in OpsCrew Managed DNS (#187)", () => {
  it("checks the domain, and www. with dns.www, as for a domain on Cloudflare", () => {
    const plan = testPlan();
    const dnssrv = (www: boolean) => ({
      ...plan,
      dns: {
        ...plan.dns,
        provider: "dnssrv" as const,
        domain: "app.example.com",
        proxied: false,
        www,
      },
    });
    expect(verifyHosts(dnssrv(false))).toEqual(["app.example.com"]);
    expect(verifyHosts(dnssrv(true))).toEqual(["app.example.com", "www.app.example.com"]);
  });
});
