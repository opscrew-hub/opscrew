import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { DnssrvApiError } from "../dnssrv/client";
import { FakeDnssrv } from "../dnssrv/testing";
import { OLD_IPV4 } from "../testing";
import { NEW_IPV4, pairHarness } from "./__fixtures__/pairs";
import {
  lowerDnssrvTtl,
  pointDnssrvBack,
  previewDnssrvSwitch,
  restoreDnssrvTtl,
  switchDnssrvRecords,
} from "./dnssrv";
import { oldServer } from "./servers";
import { moveOf, newServer } from "./session";
import { switchStep } from "./switch";
import { downtimeUntilDnsChange } from "./texts";

/**
 * A move between two cloud servers with the domain in OpsCrew Managed DNS, its records at the old
 * one, and a clock the test moves on.
 */
async function dnssrvMove(options: { www?: boolean } = {}) {
  const h = await pairHarness("hetzner", "digitalocean", { step: "deployed", dns: "none" });
  const dns = new FakeDnssrv(["example.com"]);
  dns.add("shop.example.com", "A", OLD_IPV4);
  if (options.www === true) dns.add("www.shop.example.com", "A", OLD_IPV4);
  h.session.plan = {
    ...h.session.plan,
    dns: {
      ...h.session.plan.dns,
      provider: "dnssrv",
      domain: "shop.example.com",
      zone: "example.com",
      proxied: false,
      www: options.www === true,
    },
  };
  h.session.services.dnssrv = dns;
  let now = new Date("2026-12-05T12:00:00.000Z").getTime();
  Object.assign(h.session.deps, { clock: { now: () => new Date(now) } });
  const later = (ms: number) => {
    now += ms;
  };
  return { h, dns, later };
}

type Moving = Awaited<ReturnType<typeof dnssrvMove>>["h"];

/** The A record at `host`: its address and TTL. */
const aRecord = (dns: FakeDnssrv, host = "shop.example.com") =>
  dns.stored.filter((r) => r.fqdn === host && r.type === "A").map((r) => `${r.content} ${r.ttl}`);

const FIVE_MINUTES = 5 * 60_000;

describe.skipIf(!findExecutable("git"))("opscrew retarget with OpsCrew Managed DNS (#187)", () => {
  it("lowers the TTL first and stops, and switches nothing until 5 minutes have passed", async () => {
    const { h, dns, later } = await dnssrvMove();
    const first = await switchStep(h.session, {});
    expect(first?.next.join(" ")).toContain("300 more seconds");
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);
    expect(moveOf(h.session).dnsTtlLoweredAt).toBe("2026-12-05T12:00:00.000Z");
    const asked = h.handler.requests.find((r) => r.title.startsWith("Lower the TTL"));
    expect(asked?.kind).toBe("iac-apply");
    expect(asked?.planHash).toMatch(/^[0-9a-f]{64}$/);

    // A chained run ten seconds later still switches nothing.
    later(10_000);
    const early = await switchStep(h.session, {});
    expect(early?.next.join(" ")).toContain("290 more seconds");
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);

    later(FIVE_MINUTES);
    expect(await switchStep(h.session, {})).toBeUndefined();
    expect(moveOf(h.session).step).toBe("switched");
    expect(aRecord(dns)).toEqual([`${NEW_IPV4} 60`]);
  });

  it("records the domain's URL once switched, as a deploy does", async () => {
    const { h, later } = await dnssrvMove();
    await switchStep(h.session, {});
    later(FIVE_MINUTES);
    await switchStep(h.session, {});
    expect(h.session.plan.deployment.url).toBe("https://shop.example.com");
  });

  it("without dns.www, deletes www. where it points at the old side, and leaves any other", async () => {
    // Another app may serve `www.` from the new server already.
    for (const at of [OLD_IPV4, NEW_IPV4, "203.0.113.77"]) {
      const steps = {
        lower: (h: Moving) => lowerDnssrvTtl(h.session, oldServer(h.session), "the old server", []),
        switch: (h: Moving) =>
          switchDnssrvRecords(
            h.session,
            newServer(h.session),
            "the new server",
            [],
            async () => {},
          ),
        abort: (h: Moving) =>
          pointDnssrvBack(h.session, oldServer(h.session), "the old server", [], async () => {}),
        finish: (h: Moving) => restoreDnssrvTtl(h.session, newServer(h.session)),
      };
      for (const [name, step] of Object.entries(steps)) {
        const { h, dns } = await dnssrvMove();
        dns.add("www.shop.example.com", "A", at);
        await step(h);
        expect([name, at, aRecord(dns, "www.shop.example.com")]).toEqual([
          name,
          at,
          at === OLD_IPV4 ? [] : [`${at} 300`],
        ]);
      }
    }
  });

  it("shows a script one hash for the switch off a lost server, with a www. record left there", async () => {
    const { h, dns } = await dnssrvMove();
    dns.add("www.shop.example.com", "A", OLD_IPV4);
    Object.assign(h.session.deps, { interactive: false });
    const next = newServer(h.session);
    const shown = await previewDnssrvSwitch(h.session, next, []);
    expect(shown?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
    h.session.approve = shown?.pendingPlanHash as string;
    expect(await previewDnssrvSwitch(h.session, next, [])).toBeUndefined();
    const switched = await switchDnssrvRecords(
      h.session,
      next,
      "the new server",
      [],
      async () => {},
    );
    expect(switched).toMatchObject({ outcome: { applied: true } });
    expect(aRecord(dns)).toEqual([`${NEW_IPV4} 60`]);
    expect(aRecord(dns, "www.shop.example.com")).toEqual([]);
  });

  it("puts the 300-second TTL back at --finish, and points back at the old side on --abort", async () => {
    const finished = await dnssrvMove();
    await switchStep(finished.h.session, {});
    finished.later(FIVE_MINUTES);
    await switchStep(finished.h.session, {});
    await restoreDnssrvTtl(finished.h.session, newServer(finished.h.session));
    expect(aRecord(finished.dns)).toEqual([`${NEW_IPV4} 300`]);

    const aborted = await dnssrvMove();
    await switchStep(aborted.h.session, {});
    let recorded = false;
    await pointDnssrvBack(
      aborted.h.session,
      oldServer(aborted.h.session),
      "the old server",
      [],
      async () => {
        recorded = true;
      },
    );
    expect(recorded).toBe(true);
    expect(aRecord(aborted.dns)).toEqual([`${OLD_IPV4} 300`]);
  });

  it("rolls the move back, as every refused switch does, and leaves the records at the old side", async () => {
    const { h, dns, later } = await dnssrvMove();
    await switchStep(h.session, {});
    later(FIVE_MINUTES);
    h.handler.answer = (request) => !request.title.startsWith("Switch the records of");
    await expect(switchStep(h.session, {})).rejects.toThrow();
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);
    expect(moveOf(h.session).step).toBe("deployed");
  });

  it("says what a switch that failed half-way already wrote, and --abort puts both names back", async () => {
    const { h, dns, later } = await dnssrvMove({ www: true });
    await switchStep(h.session, {});
    later(FIVE_MINUTES);
    const replace = dns.replace.bind(dns);
    dns.replace = async (zone, hostname, records) => {
      if (hostname.startsWith("www.") && records.some((r) => r.content === NEW_IPV4)) {
        throw new DnssrvApiError(
          "PROVIDER_ERROR",
          "OpsCrew Managed DNS answered HTTP 500. Nothing was changed.",
          500,
          "internal",
          { hint: "Run the command again." },
        );
      }
      return replace(zone, hostname, records);
    };
    const failure = (await switchStep(h.session, {}).catch((e: unknown) => e)) as Error;
    expect(failure.message).toContain("OpsCrew had already written A shop.example.com");
    expect(failure.message).not.toContain("Nothing was changed");
    expect(failure.message).toContain("may already point at");
    expect(moveOf(h.session).step).toBe("deployed");
    expect(aRecord(dns)).toEqual([`${NEW_IPV4} 60`]);

    dns.replace = replace;
    await pointDnssrvBack(h.session, oldServer(h.session), "the old server", [], async () => {});
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 300`]);
    expect(aRecord(dns, "www.shop.example.com")).toEqual([`${OLD_IPV4} 300`]);
  });

  it("in a script, shows the switch's hash and stops before the window touches the running app", async () => {
    const { h, dns, later } = await dnssrvMove();
    await switchStep(h.session, {});
    later(FIVE_MINUTES);
    Object.assign(h.session.deps, { interactive: false });
    const stop = await switchStep(h.session, { allowDowntime: true });
    expect(stop?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
    expect(moveOf(h.session).step).toBe("deployed");
    expect(moveOf(h.session).oldAppStoppedAt).toBeUndefined();
    expect(aRecord(dns)).toEqual([`${OLD_IPV4} 60`]);
  });

  it("never asks for --dns-switched or says the user changes the records", () => {
    const plan = {
      dns: { provider: "dnssrv" as const, domain: "shop.example.com", proxied: false, www: false },
    };
    expect(downtimeUntilDnsChange(plan as never, true)).toBe(false);
  });
});

describe.skipIf(!findExecutable("git"))(
  "--abort and a retried switch with OpsCrew Managed DNS (#187)",
  () => {
    it("records the abort only once its records plan is approved, and never for nothing to change", async () => {
      // Nothing to change: the records already point at the old side at 300, CAA included.
      const quiet = await dnssrvMove();
      await pointDnssrvBack(
        quiet.h.session,
        oldServer(quiet.h.session),
        "the old server",
        [],
        async () => {},
      );
      let recorded = false;
      await pointDnssrvBack(
        quiet.h.session,
        oldServer(quiet.h.session),
        "the old server",
        [],
        async () => {
          recorded = true;
        },
      );
      expect(recorded).toBe(false);

      // A change, refused.
      const refused = await dnssrvMove();
      await switchStep(refused.h.session, {});
      refused.h.handler.answer = (request) => !request.title.startsWith("Point the records of");
      await expect(
        pointDnssrvBack(
          refused.h.session,
          oldServer(refused.h.session),
          "the old server",
          [],
          async () => {
            recorded = true;
          },
        ),
      ).rejects.toThrow();
      expect(recorded).toBe(false);
    });

    it("keeps the first lowering's time after a switch that failed half-way, so no second wait", async () => {
      const { h, dns, later } = await dnssrvMove({ www: true });
      await switchStep(h.session, {});
      const loweredAt = moveOf(h.session).dnsTtlLoweredAt;
      later(FIVE_MINUTES);
      const replace = dns.replace.bind(dns);
      dns.replace = async (zone, hostname, records) => {
        if (hostname.startsWith("www.") && records.some((r) => r.content === NEW_IPV4)) {
          throw new Error("synthetic failure");
        }
        return replace(zone, hostname, records);
      };
      await expect(switchStep(h.session, {})).rejects.toThrow();
      dns.replace = replace;
      // The retry lowers the apex back at the old side, keeps the first time, and switches at once.
      expect(await switchStep(h.session, {})).toBeUndefined();
      expect(moveOf(h.session).dnsTtlLoweredAt).toBe(loweredAt);
      expect(aRecord(dns)).toEqual([`${NEW_IPV4} 60`]);
    });
  },
);
