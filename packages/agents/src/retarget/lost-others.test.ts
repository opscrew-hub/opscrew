/**
 * What runs beside a move off a lost server (feature 105): a second command of the same move, and
 * `status`, `drift` and `destroy`. None of them waits for the server that is gone or says that the
 * app is, and no two of them undo each other's work.
 */
import { findExecutable } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { runDestroy } from "../destroy/run";
import { runDrift } from "../drift/run";
import { readServerAddresses } from "../shared";
import { SH_AVAILABLE } from "../snapshot/__fixtures__/server";
import { componentStatusReport } from "../status/run";
import { OLD_IPV4 } from "../testing";
import { caught, crashAfter } from "./__fixtures__/assert";
import { abort, broken, type LostWorld, lostWorld, planOf } from "./__fixtures__/lost";
import { copiesWorld, NEWEST } from "./__fixtures__/lost-copies";

/** Runs `meanwhile` once, while the create plan waits for its approval. */
function whileAsked(w: LostWorld, meanwhile: () => Promise<unknown>): void {
  const ask = w.handler.request.bind(w.handler);
  let armed = true;
  w.handler.request = async (request) => {
    if (armed && request.kind === "iac-apply") {
      armed = false;
      await meanwhile();
    }
    return ask(request);
  };
}

describe.skipIf(!findExecutable("git"))("two commands at once on a lost server's move", () => {
  it("creates nothing once another one undid the move", async () => {
    const w = await lostWorld();
    whileAsked(w, () => abort(w));
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("Another OpsCrew command changed this move");
    expect(error.message).toContain("Nothing was created.");
    expect(error.hint).toContain("`opscrew status`");
    expect(w.engine.applied).toEqual([]);
    expect((await planOf(w)).retarget).toBeUndefined();
    expect((await readServerAddresses(w.paths)).retarget).toBeUndefined();
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
  });

  it("creates nothing for a move another one undid and began again", async () => {
    const w = await lostWorld();
    whileAsked(w, async () => {
      await abort(w);
      // The other one waits for its own approval, at the same step.
      const yes = w.handler.answer;
      w.handler.answer = (request) => (request.kind === "iac-apply" ? false : yes(request));
      await caught(w.move(w.lose));
      w.handler.answer = yes;
    });
    const error = await caught(w.move(w.lose));
    expect(error.message).toContain("Another OpsCrew command changed this move");
    expect(w.engine.applied).toEqual([]);
    expect((await planOf(w)).retarget?.step).toBe("renamed");
    expect(await w.settle()).toMatchObject({ step: "switched", done: true });
  });

  it("creates no second server once another one made it", async () => {
    const w = await lostWorld();
    let other: unknown;
    whileAsked(w, async () => {
      other = await w.move();
    });
    const error = await caught(w.move(w.lose));
    expect(other).toMatchObject({ step: "switched", done: true });
    expect(error.message).toContain("Another OpsCrew command changed this move");
    const made = w.events.filter((e) => e.type === "apply" && e.creates.length > 0);
    expect(made).toHaveLength(1);
    expect((await planOf(w)).retarget?.step).toBe("switched");
  });
});

describe.skipIf(!SH_AVAILABLE)("two restores at once", () => {
  it("writes nothing more once another one started the app on its data", async () => {
    const w = await copiesWorld();
    w.put(NEWEST);
    await w.begin();
    const append = w.audit.append.bind(w.audit);
    let other: unknown;
    let armed = true;
    w.audit.append = async (entry) => {
      const kept = await append(entry);
      if (armed && entry.action === "put a copy of the data on the server") {
        armed = false;
        other = await w.go();
      }
      return kept;
    };
    const error = await caught(w.go());
    expect(other).toMatchObject({ step: "switched", done: true });
    expect(error.message).toContain("Another OpsCrew command started shop");
    expect(error.message).not.toContain("stays off");
    expect(w.starts).toEqual([`db of ${NEWEST}`]);
    expect(w.restored).toHaveLength(1);
    expect(w.hosts.host(w.newServer.ipv4)).toMatchObject({ app: true });
    expect(w.held()).toBe(false);
    expect((await planOf(w)).retarget?.step).toBe("switched");
  });
});

describe.skipIf(!findExecutable("git"))("other commands during a lost server's move", () => {
  const status = async (w: LostWorld) => {
    const services = { remote: w.services.remote, own: w.services.own, deploys: null };
    const { lines } = await componentStatusReport(w.deps, await planOf(w), {
      services: services as Parameters<typeof componentStatusReport>[2] extends
        | { services?: infer S }
        | undefined
        ? S
        : never,
    });
    return lines.join("\n");
  };

  it("status asks the new server alone, and says so while there is none", async () => {
    const w = await lostWorld({
      change: (plan) => ({
        ...plan,
        deployment: { ...plan.deployment, firstDeployAt: "2026-10-12T09:00:00.000Z" },
      }),
    });
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, w.lose);
    const before = w.events.length;
    expect(await status(w)).toContain("is lost, and the new one isn't there yet");
    expect(w.events.slice(before).filter((e) => e.type === "remote")).toEqual([]);
    expect(w.touched).toEqual([]);

    w.handler.answer = () => true;
    crashAfter(w, "deployed");
    await broken(w);
    const then = w.events.length;
    const said = await status(w);
    expect(said).not.toMatch(/is lost|no longer|nothing is deployed/i);
    const hosts = w.events.slice(then).flatMap((e) => (e.type === "remote" ? [e.host] : []));
    expect(new Set(hosts)).toEqual(new Set([w.newServer.ipv4]));
    expect(hosts).not.toContain(OLD_IPV4);
    expect(w.touched).toEqual([]);
  });

  it.each(["drift", "destroy"] as const)(
    "%s changes nothing, asks nobody and names what goes on",
    async (command) => {
      const w = await lostWorld();
      const run = () =>
        command === "drift"
          ? runDrift(w.deps, {})
          : runDestroy(w.deps, { confirm: async () => true });
      for (const step of ["renamed", "created"]) {
        crashAfter(w, step);
        await broken(w, step === "renamed" ? w.lose : {});
        const plan = await planOf(w);
        const events = w.events.length;
        const error = await caught(run());
        expect(error.message).toMatch(/move to DigitalOcean is in progress/);
        expect(error.hint).toContain("`opscrew retarget`");
        expect(error.hint).toContain("while the new side doesn't exist yet");
        expect(`${error.message} ${error.hint}`).not.toMatch(/nothing is deployed|is gone/i);
        expect(w.events).toHaveLength(events);
        expect(await planOf(w)).toEqual(plan);
        expect(w.touched).toEqual([]);
      }
    },
  );
});
