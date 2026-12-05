import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { FakeDnssrv } from "../dnssrv/testing";
import { OLD_IPV4 } from "../testing";
import { NEW_IPV4, pairHarness } from "./__fixtures__/pairs";
import { pointDnssrvBack, restoreDnssrvTtl } from "./dnssrv";
import { oldServer } from "./servers";
import { moveOf, newServer } from "./session";
import { switchStep } from "./switch";

/** A move between two cloud servers with the domain in OpsCrew Managed DNS, its records at the old one. */
async function dnssrvMove() {
  const h = await pairHarness("hetzner", "digitalocean", { step: "migrated", dns: "none" });
  const dns = new FakeDnssrv(["example.com"]);
  dns.add("shop.example.com", "A", OLD_IPV4);
  h.session.plan = {
    ...h.session.plan,
    dns: {
      ...h.session.plan.dns,
      provider: "dnssrv",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: false,
    },
  };
  h.session.services.dnssrv = dns;
  return { h, dns };
}

/** The A record at the domain: its address and TTL. */
const aRecord = (dns: FakeDnssrv) =>
  dns.stored
    .filter((r) => r.fqdn === "shop.example.com" && r.type === "A")
    .map((r) => `${r.content} ${r.ttl}`);

describe.skipIf(!findExecutable("git"))("opscrew retarget with OpsCrew Managed DNS (#187)", () => {
  it("lowers the TTL first and stops, so resolvers drop the old one before the switch", async () => {
    const { h, dns } = await dnssrvMove();
    const stop = await switchStep(h.session, {});
    expect(stop?.done).toBe(false);
    expect(stop?.next.join(" ")).toContain("wait 5 minutes");
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);
    expect(moveOf(h.session).step).toBe("migrated");
    const asked = h.handler.requests.find((r) => r.title.startsWith("Lower the TTL"));
    expect(asked?.kind).toBe("iac-apply");
    expect(asked?.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("switches the records to the new side at 60 seconds on the next run", async () => {
    const { h, dns } = await dnssrvMove();
    await switchStep(h.session, {});
    expect(await switchStep(h.session, {})).toBeUndefined();
    expect(moveOf(h.session).step).toBe("switched");
    expect(aRecord(dns)).toEqual([`${NEW_IPV4} 60`]);
    expect(h.handler.requests.some((r) => r.title.startsWith("Switch the records of"))).toBe(true);
  });

  it("puts the 300-second TTL back at --finish, and points back at the old side on --abort", async () => {
    const finished = await dnssrvMove();
    await switchStep(finished.h.session, {});
    await switchStep(finished.h.session, {});
    await restoreDnssrvTtl(finished.h.session, newServer(finished.h.session));
    expect(aRecord(finished.dns)).toEqual([`${NEW_IPV4} 300`]);

    const aborted = await dnssrvMove();
    await switchStep(aborted.h.session, {});
    await pointDnssrvBack(aborted.h.session, oldServer(aborted.h.session), "the old server");
    expect(aRecord(aborted.dns)).toEqual([`${OLD_IPV4} 300`]);
  });

  it("rolls the move back, as every refused switch does, and leaves the records at the old side", async () => {
    const { h, dns } = await dnssrvMove();
    await switchStep(h.session, {});
    h.handler.answer = (request) => !request.title.startsWith("Switch the records of");
    await expect(switchStep(h.session, {})).rejects.toThrow();
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);
    expect(moveOf(h.session).step).toBe("deployed");
  });
});
