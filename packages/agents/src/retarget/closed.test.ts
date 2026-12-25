// Feature 107: an app that `opscrew maintenance on` closed while a move is under way never opens on
// either side of it without `opscrew maintenance off`.
import { findExecutable } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { FakeDnssrv } from "../dnssrv/testing";
import { type MoveHarness, moveHarness, OLD_IPV4 } from "../testing";
import { caught, crashAfter, moveOnDisk, run, trail } from "./__fixtures__/assert";
import { NEW_IPV4, type PairHarness, pairHarness } from "./__fixtures__/pairs";
import { abortRetarget } from "./abort";
import { moveOf } from "./session";
import { switchStep } from "./switch";
import { maintenanceWindow } from "./window";

const WINDOW = "Maintenance window";
/** What a refused switch says once visitors are sent to the new side already. */
const LED = "already point at";
const LED_BY_HAND = "You confirmed that visitors go to";

/** Approves everything; the app closes on the old side while the request titled `title` waits. */
function closeDuring(h: Pick<MoveHarness, "handler" | "hosts">, title: string): void {
  h.handler.answer = (request) => {
    if (request.title.startsWith(title)) h.hosts.host(OLD_IPV4).closed = true;
    return true;
  };
}

/** The app closes on the old side right after its window stopped it there. */
function closeOnceStopped(h: Pick<MoveHarness, "hosts">): void {
  h.hosts.fail = (host, op) => {
    if (host === OLD_IPV4 && op === "stop app") h.hosts.host(OLD_IPV4).closed = true;
    return undefined;
  };
}

/** The old server's next `count` answers to whether the app is closed there never come. */
function missAnswers(h: Pick<MoveHarness, "hosts">, count: number): () => number {
  let left = count;
  h.hosts.fail = (host, op) => {
    if (host !== OLD_IPV4 || op !== "closed?" || left === 0) return undefined;
    left--;
    return new Error("ssh: connection timed out");
  };
  return () => left;
}

/** What changed on the two servers since the last approval of `h`. */
function sinceApproval(h: PairHarness): string[] {
  const lines = trail(h.events);
  return lines
    .slice(lines.lastIndexOf("approve remote-exec"))
    .filter((line) => line.startsWith(OLD_IPV4) || line.startsWith(NEW_IPV4));
}

const abort = (h: MoveHarness) =>
  abortRetarget(h.deps, { services: h.services, confirm: h.confirm });

describe.skipIf(!findExecutable("git"))("a move of an app that closes meanwhile (107)", () => {
  it.each([
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as const)(
    "%s to %s: the window stops and copies nothing once the app is closed, and deploys go on",
    async (from, to) => {
      const h = await pairHarness(from, to, { cache: true });
      closeDuring(h, WINDOW);
      const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining("closed for maintenance"),
      });
      expect(error.hint).toContain("opscrew maintenance off");
      expect(error.hint).toContain("opscrew retarget --abort");
      expect(sinceApproval(h)).toEqual([]);
      expect(h.hosts.host(OLD_IPV4)).toMatchObject({ app: true, db: "orders before the move" });
      expect(moveOf(h.session)).toMatchObject({ step: "deployed" });
      expect(moveOf(h.session).oldAppStoppedAt).toBeUndefined();
      expect(h.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}").toBe("{}");

      // The way out: open it, and the move goes on.
      h.hosts.host(OLD_IPV4).closed = false;
      h.handler.answer = () => true;
      expect(await maintenanceWindow(h.session, { allowDowntime: true })).toBe("done");
    },
  );

  it("the window begins only once the old server said that the app is open", async () => {
    const h = await pairHarness("hetzner", "digitalocean", { cache: true });
    h.hosts.fail = (host, op) =>
      host === OLD_IPV4 && op === "closed?" ? new Error("ssh: connection timed out") : undefined;
    const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
    expect(error.message).toContain("did not say whether the app is closed for maintenance");
    expect(error.message).not.toContain(OLD_IPV4);
    expect(sinceApproval(h)).toEqual([]);
    expect(moveOf(h.session).oldAppStoppedAt).toBeUndefined();
  });

  it("goes no further with a closed app, before anything is asked or changed", async () => {
    const h = await moveHarness();
    crashAfter(h, "created");
    await expect(run(h)).rejects.toThrow("interrupted");
    h.hosts.host(OLD_IPV4).closed = true;
    const mark = h.events.length;
    const error = await caught(run(h));
    expect(error.message).toContain("closed for maintenance");
    expect(error.hint).toContain("opscrew maintenance off");
    expect(trail(h.events.slice(mark))).toEqual([]);
    expect((await moveOnDisk(h))?.step).toBe("created");
  });

  it("a window that fails leaves an app that closed meanwhile closed, with its databases running", async () => {
    const h = await pairHarness("hetzner", "digitalocean", { cache: true });
    closeOnceStopped(h);
    h.handler.answer = (request) => {
      if (request.title.startsWith(WINDOW)) {
        h.hosts.docker(NEW_IPV4).fail("PUT", /\/archive/, 500, "no space left on device");
      }
      return true;
    };
    const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
    expect(error.message).toContain("The maintenance window failed");
    expect(error.message).toContain("still closed for maintenance");
    expect(error.message).toContain("opscrew maintenance off");
    expect(error.message).not.toContain("runs again");
    expect(h.hosts.host(OLD_IPV4).app).toBe(false);
    expect(sinceApproval(h)).toContain(`${OLD_IPV4} start db cache`);
    // The window hasn't begun any more, so `off` opens the app.
    expect(moveOf(h.session)).toMatchObject({ step: "deployed" });
    expect(moveOf(h.session).oldAppStoppedAt).toBeUndefined();
  });

  it("starts nothing on the way back when the old server doesn't say whether the app is closed", async () => {
    const h = await moveHarness();
    crashAfter(h, "migrated");
    await expect(run(h)).rejects.toThrow("interrupted");
    h.hosts.fail = (host, op) =>
      host === OLD_IPV4 && op === "closed?" ? new Error("ssh: connection timed out") : undefined;
    const error = await caught(abort(h));
    expect(error.message).toContain("did not say whether the app is closed for maintenance");
    expect(h.hosts.host(OLD_IPV4).app).toBe(false);
    expect((await moveOnDisk(h))?.oldAppStoppedAt).toBeDefined();
    h.hosts.fail = undefined;
    expect(await abort(h)).toMatchObject({ step: "aborted" });
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
  });

  it("starts nothing on the way back when it closes after that look", async () => {
    const h = await pairHarness("hetzner", "digitalocean", { cache: true });
    h.hosts.fail = (host, op) => {
      if (host === OLD_IPV4 && op.startsWith("start db")) h.hosts.host(OLD_IPV4).closed = true;
      return undefined;
    };
    h.handler.answer = (request) => {
      if (request.title.startsWith(WINDOW)) {
        h.hosts.docker(NEW_IPV4).fail("PUT", /\/archive/, 500, "no space left on device");
      }
      return true;
    };
    const error = await caught(maintenanceWindow(h.session, { allowDowntime: true }));
    expect(error.message).toContain("still closed for maintenance");
    expect(error.message).not.toContain("runs again");
    expect(h.hosts.host(OLD_IPV4).app).toBe(false);
    expect(moveOf(h.session).oldAppStoppedAt).toBeUndefined();
  });

  it("starts the app on the way back after two missed answers", async () => {
    const h = await moveHarness();
    crashAfter(h, "migrated");
    await expect(run(h)).rejects.toThrow("interrupted");
    const left = missAnswers(h, 2);
    expect(await abort(h)).toMatchObject({ step: "aborted" });
    expect(left()).toBe(0);
    expect(h.hosts.host(OLD_IPV4).app).toBe(true);
  });

  it.each(["migrated", "deployed"])(
    "an abort after %s finishes, leaves a closed app closed and says how it opens",
    async (step) => {
      const h = await moveHarness();
      crashAfter(h, step);
      await expect(run(h)).rejects.toThrow("interrupted");
      const before = h.hosts.host(OLD_IPV4).app;
      h.hosts.host(OLD_IPV4).closed = true;
      const mark = h.events.length;
      expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
      expect(h.hosts.host(OLD_IPV4).app).toBe(before);
      const lines = trail(h.events.slice(mark));
      expect(lines).not.toContain(`${OLD_IPV4} start app`);
      expect(lines.includes(`${OLD_IPV4} start db`)).toBe(step === "migrated");
      const text = h.reporter.text();
      expect(text).toMatch(/The move is aborted.*still closed for maintenance/);
      expect(text).toContain("opscrew maintenance off");
      expect(text).not.toContain("does not answer its health check");
      expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
    },
  );

  describe("the switch", () => {
    it("of an app without data points no DNS record at the new server", async () => {
      const h = await moveHarness({ postgres: false });
      h.handler.answer = (request) => {
        if (request.title.includes("2 to update")) h.hosts.host(OLD_IPV4).closed = true;
        return true;
      };
      const error = await caught(run(h));
      expect(error.message).toContain("closed for maintenance");
      expect(error.message).not.toContain("runs again");
      expect(error.message).not.toContain(LED);
      expect(error.message).not.toContain("may already point");
      expect(error.hint).toContain("opscrew maintenance off");
      expect(h.engine.dnsServer()?.ipv4).toBe(OLD_IPV4);
      expect((await moveOnDisk(h))?.step).toBe("deployed");
    });

    it("whose records already point at the new server isn't recorded either", async () => {
      const h = await moveHarness({ postgres: false });
      await run(h);
      const plan = await readArtifact("plan", h.paths.files.plan);
      const move = plan.retarget ?? expect.fail("the plan has no move");
      await writeArtifact("plan", h.paths.files.plan, {
        ...plan,
        retarget: { ...move, step: "migrated" },
      });
      h.hosts.host(OLD_IPV4).closed = true;
      const error = await caught(run(h));
      expect(error.message).toContain("closed for maintenance");
      expect(error.message).toContain(LED);
      expect(error.message).toMatch(/`opscrew retarget` completes the switch.*--abort/);
      expect(error.hint).toMatch(/opscrew maintenance off.*opscrew retarget.*--abort/);
      expect((await moveOnDisk(h))?.step).toBe("deployed");
    });

    it("asks again after a missed answer, so a closed app stays closed", async () => {
      const h = await moveHarness({ postgres: false });
      let left = () => 2;
      h.handler.answer = (request) => {
        if (request.title.includes("2 to update")) {
          h.hosts.host(OLD_IPV4).closed = true;
          left = missAnswers(h, 2);
        }
        return true;
      };
      const error = await caught(run(h));
      expect(error.message).toContain("closed for maintenance");
      expect(left()).toBe(0);
      expect(h.engine.dnsServer()?.ipv4).toBe(OLD_IPV4);
      expect(h.reporter.text()).not.toContain("did not say");
    });

    it("made by hand records nothing and starts no web server there", async () => {
      const h = await moveHarness({ dns: "none", postgres: false });
      closeDuring(h, "Switch ");
      const error = await caught(run(h));
      expect(error.message).toContain("closed for maintenance");
      expect(error.message).toContain(LED_BY_HAND);
      expect(error.message).toContain("point the records back at");
      expect(error.hint).toMatch(/opscrew maintenance off.*opscrew retarget.*--abort/);
      expect((await moveOnDisk(h))?.step).toBe("deployed");
      expect(h.hosts.host(h.newServer.ipv4).caddy).toBe(false);
    });

    it("after the window goes back before it, and the app stays closed", async () => {
      const h = await moveHarness();
      closeOnceStopped(h);
      const error = await caught(run(h));
      expect(error.message).toContain("still closed for maintenance");
      expect(h.engine.dnsServer()?.ipv4).toBe(OLD_IPV4);
      expect(h.hosts.host(OLD_IPV4).app).toBe(false);
      const move = await moveOnDisk(h);
      expect(move?.step).toBe("deployed");
      expect(move?.oldAppStoppedAt).toBeUndefined();
    });

    it("in OpsCrew Managed DNS writes no record", async () => {
      const h = await pairHarness("hetzner", "digitalocean", { dns: "none" });
      const dns = new FakeDnssrv(["example.com"]);
      dns.add("shop.example.com", "A", OLD_IPV4);
      const { plan } = h.session;
      h.session.plan = {
        ...plan,
        dns: { ...plan.dns, provider: "dnssrv", domain: "shop.example.com", zone: "example.com" },
        retarget: { ...moveOf(h.session), empty: ["db"] },
      };
      h.session.services.dnssrv = dns;
      let now = Date.UTC(2026, 11, 5, 12);
      Object.assign(h.session.deps, { clock: { now: () => new Date(now) } });
      await switchStep(h.session, {});
      now += 5 * 60_000;
      const before = structuredClone(dns.stored);
      expect(before.map((record) => record.content)).toContain(OLD_IPV4);
      closeDuring(h, "Switch the records of");
      const error = await caught(switchStep(h.session, {}));
      expect(error.message).toContain("closed for maintenance");
      expect(dns.stored).toEqual(before);
      expect(moveOf(h.session).step).toBe("deployed");

      // Nor does one whose records an earlier run wrote already.
      h.hosts.host(OLD_IPV4).closed = false;
      h.handler.answer = () => true;
      await switchStep(h.session, {});
      expect(moveOf(h.session).step).toBe("switched");
      h.session.plan = {
        ...h.session.plan,
        retarget: { ...moveOf(h.session), step: "migrated" },
      };
      h.hosts.host(OLD_IPV4).closed = true;
      const again = await caught(switchStep(h.session, {}));
      expect(again.message).toContain("closed for maintenance");
      expect(again.message).toContain(LED);
      expect(moveOf(h.session).step).toBe("deployed");
    });
  });
});
