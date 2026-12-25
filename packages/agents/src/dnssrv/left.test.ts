/**
 * Which names an app leaves at an edge (#599) when this computer's record of the last apply, or its
 * copy of the state, may be out of date. Gcore gives every app of an account the same address, so
 * only the domain that was deployed last tells whose a name there is.
 */
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { DnssrvApiError } from "./client";
import { readDnssrvEdge, recordDnssrvEdge } from "./edge";
import { doubtfulAtEdge, doubtfulNote, leftAtEdge } from "./left";
import { FakeDnssrv } from "./testing";

const SHARED = "cl-ab12cd34.gcdn.co";
const OWN = "opscrew-shop.b-cdn.net";
const OLD = "app.example.com";
const NEW = "new.example.com";
type EdgeId = "bunny" | "gcore";

const planAt = (
  domain: string,
  deployed: string | undefined,
  edge: EdgeId = "gcore",
  www = false,
) => {
  const base = testPlan({ domain });
  return {
    ...base,
    dns: { provider: "dnssrv", edge, domain, zone: "example.com", proxied: true, www },
    deployment: {
      ...base.deployment,
      lastApplyAt: "2026-12-01T10:00:00.000Z",
      ...(deployed === undefined ? {} : { url: `https://${deployed}` }),
    },
  } as DeployPlan;
};
const edgeAt = (cname: string) => ({
  displayName: cname === OWN ? "Bunny.net" : "Gcore",
  ...{ cname, ipv4: [], ipv6: [], validation: [] },
});
const stateAt = (domain: string, cname: string, id: EdgeId = "gcore") => ({
  id,
  outputs: async () => ({ url: `https://${domain}`, edge_cname_target: cname }),
});

/** A computer whose record says `recorded`, and whose committed infrastructure serves `values`. */
async function computer(
  recorded?: { domain: string; www?: boolean; cname?: string },
  values: Record<string, unknown> = {},
) {
  const deps = await createTestPhaseDeps({
    runner: {
      run: async (_command: string, args: readonly string[]) => ({
        exitCode: 0,
        stderr: "",
        stdout: args.at(-1)?.endsWith(".json") ? JSON.stringify(values) : "",
      }),
    },
  } as Parameters<typeof createTestPhaseDeps>[0]);
  if (recorded !== undefined) {
    const cname = recorded.cname ?? SHARED;
    const edge = cname === OWN ? "bunny" : "gcore";
    await recordDnssrvEdge(
      deps.paths,
      planAt(recorded.domain, recorded.domain, edge, recorded.www === true),
      edgeAt(cname),
    );
  }
  return deps;
}

const zone = (...names: [string, string][]) => {
  const dns = new FakeDnssrv(["example.com"]);
  for (const [name, cname] of names) dns.add(name, "CNAME", cname);
  return dns;
};

describe("two apps at the edge address of one account", () => {
  /** App 1 left {@link OLD} for {@link NEW} on another computer; app 2 serves {@link OLD} now. */
  const dns = zone([OLD, SHARED], [NEW, SHARED]);
  const client = () => dns;

  for (const teardown of [undefined, true] as const) {
    const what = teardown ? "destroy" : "provision";
    const mode = teardown ? { teardown } : {};

    it(`${what} leaves the other app's name alone where this computer's record is outdated`, async () => {
      const deps = await computer({ domain: OLD });
      const plan = planAt(NEW, NEW);
      const state = stateAt(NEW, SHARED);
      expect(await leftAtEdge(deps, { plan, client, ...mode })).toBeUndefined();
      expect(await leftAtEdge(deps, { plan, client, state, ...mode })).toBeUndefined();
    });

    it(`${what} leaves it alone where the state on this computer is outdated too`, async () => {
      const state = stateAt(OLD, SHARED);
      for (const deps of [await computer({ domain: OLD }), await computer()]) {
        const plan = planAt(NEW, NEW);
        expect(await leftAtEdge(deps, { plan, client, state, ...mode })).toBeUndefined();
        const doubtful = await doubtfulAtEdge(deps, { plan, client, state, ...mode });
        expect(doubtful?.names).toEqual([OLD]);
      }
    });

    it(`${what} names it in a warning, since it can't tell whose it is`, async () => {
      const deps = await computer({ domain: OLD });
      const plan = planAt(NEW, NEW);
      const doubtful = await doubtfulAtEdge(deps, { plan, client, ...mode });
      expect(doubtful).toMatchObject({ names: [OLD], displayName: "Gcore" });
      if (doubtful === undefined) return;
      const note = doubtfulNote(doubtful, "shop");
      for (const part of [OLD, SHARED, "Gcore", "deleted nothing", "OpsCrew dashboard"]) {
        expect(note).toContain(part);
      }
    });
  }

  it("still finds the name that the last deploy served, by the record or by the state", async () => {
    const plan = planAt(NEW, OLD);
    const recorded = await leftAtEdge(await computer({ domain: OLD }), { plan, client });
    expect(recorded).toMatchObject({ names: [OLD], whole: true });
    const deps = await computer();
    const state = stateAt(OLD, SHARED);
    expect(await leftAtEdge(deps, { plan, client, state })).toMatchObject({ names: [OLD] });
    // A record of an even older name does not hide it.
    const outdated = await computer({ domain: "older.example.com" });
    expect(await leftAtEdge(outdated, { plan, client, state })).toMatchObject({ names: [OLD] });
  });

  it("says nothing of a name that points elsewhere, is gone, or is another project's", async () => {
    const deps = await computer({ domain: OLD });
    const plan = planAt(NEW, NEW);
    for (const there of [zone(), zone([OLD, "elsewhere.example.net"])]) {
      expect(await doubtfulAtEdge(deps, { plan, client: () => there })).toBeUndefined();
    }
    const theirs = zone([OLD, SHARED]);
    theirs.elsewhere.push(OLD);
    expect(await doubtfulAtEdge(deps, { plan, client: () => theirs })).toBeUndefined();
  });

  it("says so when it can't look", async () => {
    const deps = await computer({ domain: OLD });
    const plan = planAt(NEW, NEW);
    const failing = zone();
    failing.records = async () => {
      throw new DnssrvApiError("PROVIDER_ERROR", "HTTP 500.", 500, undefined, { hint: "Again." });
    };
    const doubtful = await doubtfulAtEdge(deps, { plan, client: () => failing });
    expect(doubtful).toMatchObject({ names: [OLD], unseen: true });
    expect(doubtful && doubtfulNote(doubtful, "shop")).toContain("can't look");
  });

  it("believes the record of where the names point only for the domain deployed last", async () => {
    const deps = await computer({ domain: OLD });
    expect(await readDnssrvEdge(deps.paths, planAt(OLD, OLD))).toMatchObject({ cname: SHARED });
    // The plan was edited back to the old name, which app 2 serves by now.
    expect(await readDnssrvEdge(deps.paths, planAt(OLD, NEW))).toBeUndefined();
  });
});

describe("an edge address that is the app's own", () => {
  it("keeps finding a name of this computer's outdated record there", async () => {
    const deps = await computer({ domain: OLD, cname: OWN });
    const dns = zone([OLD, OWN]);
    const plan = planAt(NEW, NEW, "bunny");
    const client = () => dns;
    expect(await leftAtEdge(deps, { plan, client })).toMatchObject({ names: [OLD] });
    const state = stateAt(NEW, OWN, "bunny");
    expect(await leftAtEdge(deps, { plan, client, state })).toMatchObject({ names: [OLD] });
  });
});

describe("the www. of a domain that leaves", () => {
  const www = `www.${OLD}`;
  const client = () => zone([OLD, SHARED], [www, SHARED]);
  const plan = planAt(NEW, OLD);
  const state = stateAt(OLD, SHARED);

  it("is looked at only when the committed infrastructure served it", async () => {
    const without = await computer(undefined, { domain: OLD, www: false });
    expect((await leftAtEdge(without, { plan, client, state }))?.hostnames).toEqual([OLD]);
    const unknown = await computer();
    expect((await leftAtEdge(unknown, { plan, client, state }))?.hostnames).toEqual([OLD]);
    const withWww = await computer(undefined, { domain: OLD, www: true });
    expect((await leftAtEdge(withWww, { plan, client, state }))?.names).toEqual([OLD, www]);
  });

  it("is only named when this computer's record alone says so", async () => {
    const deps = await computer({ domain: OLD, www: true }, { domain: OLD, www: false });
    const left = await leftAtEdge(deps, { plan, client });
    expect(left?.names).toEqual([OLD]);
    const doubtful = await doubtfulAtEdge(deps, { plan, client, left });
    expect(doubtful?.names).toEqual([www]);
  });
});
