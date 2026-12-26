import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { fakeManagedZone } from "./__fixtures__/cloudflare-zone";
import { PlanRefusedError } from "./approvals";
import { appRecord } from "./managed-dns";
import { earlierRecords, noteManagedDomain, removeEarlierDns } from "./managed-dns-left";

const ZONE = "example.com";
const OLD = `shop.${ZONE}`;
const NEW = `store.${ZONE}`;
const LB = "lb-1.eu-central-1.elb.amazonaws.com";

/** What an apply for the domain before left in the state. */
const AWS = {
  acm_validation_records: [{ name: `_abc.${OLD}.`, value: "_xyz.acm-validations.aws." }],
  app_endpoint: LB,
};

/** What an apply left on a cloud's server, which has no validation records. */
const SERVER = { app_endpoint: "203.0.113.9" };

const plan = (domain: string | undefined = NEW, provider = "cloudflare", www = false) =>
  ({
    app: { name: "shop" },
    dns: { provider, www, ...(domain === undefined ? {} : { domain }) },
  }) as unknown as DeployPlan;

async function setup(answers?: boolean[], env: Record<string, string> | undefined = undefined) {
  const cf = fakeManagedZone(ZONE);
  const add = (type: string, name: string, content: string, comment = OPSCREW_MANAGED_COMMENT) =>
    cf.fake.addRecord(cf.zone, { type, name, content, comment });
  add("CNAME", `_abc.${OLD}`, "_xyz.acm-validations.aws");
  add("CNAME", OLD, LB);
  const handler = new ScriptedApprovalHandler(answers);
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    env: env ?? { CLOUDFLARE_API_TOKEN: cf.token },
  });
  deps.fetch = cf.fake.fetch;
  const run = (
    outputs: Record<string, unknown> = AWS,
    options: { plan?: DeployPlan; planOnly?: boolean; moving?: boolean } = {},
  ) =>
    removeEarlierDns(deps, {
      plan: options.plan ?? plan(),
      provider: "AWS",
      outputs,
      records: [appRecord(NEW, String(outputs.app_endpoint), "Points at the app.")],
      planOnly: options.planOnly === true,
      moving: options.moving === true,
      command: "opscrew provision",
    });
  return { ...cf, add, handler, deps, run };
}

describe("the names an app on a managed cloud leaves (#607)", () => {
  it("are none while the outputs name the plan's domain, and none without an earlier apply", () => {
    expect(earlierRecords(plan(OLD), AWS)).toBeUndefined();
    expect(earlierRecords(plan(), {})).toBeUndefined();
    // With `www.` turned off, its validation record is still this domain's.
    const www = {
      ...AWS,
      acm_validation_records: [
        ...AWS.acm_validation_records,
        { name: `_def.www.${OLD}.`, value: "_uvw.acm-validations.aws." },
      ],
    };
    expect(earlierRecords(plan(OLD), www)).toBeUndefined();
  });

  it("come from the validation records, else from the domain deployed last", () => {
    expect(earlierRecords(plan(), AWS)?.domain).toBe(OLD);
    expect(earlierRecords(plan(), SERVER)).toBeUndefined();
    expect(earlierRecords(plan(OLD), SERVER, OLD)).toBeUndefined();
    const left = earlierRecords(plan(), SERVER, OLD);
    expect(left?.domain).toBe(OLD);
    expect(left?.records).toContainEqual(
      expect.objectContaining({ type: "A", name: OLD, content: "203.0.113.9" }),
    );
    // The records the last apply made say it better than the note.
    expect(earlierRecords(plan(OLD), AWS, NEW)).toBeUndefined();
  });

  it("have `www.` of the plan's domain among them, unless the plan or the last apply has both", () => {
    const www = `www.${NEW}`;
    const validation = (...names: string[]) => ({
      acm_validation_records: names.map((name) => ({ name: `_abc.${name}.`, value: "_x.aws." })),
      app_endpoint: LB,
    });
    expect(earlierRecords(plan(), SERVER, www)?.domain).toBe(www);
    expect(earlierRecords(plan(), validation(www))?.domain).toBe(www);
    expect(earlierRecords(plan(), validation(www, NEW))).toBeUndefined();
    expect(earlierRecords(plan(NEW, "cloudflare", true), SERVER, www)).toBeUndefined();
    expect(earlierRecords(plan(NEW, "cloudflare", true), validation(www))).toBeUndefined();
  });

  it("lose the records that lead to this app, through a plan of their own with the app's name typed", async () => {
    const s = await setup();
    s.add("CNAME", `www.${OLD}`, LB);
    s.add("CNAME", `blog.${ZONE}`, LB);
    s.add("TXT", OLD, '"mine"', "");
    const outcome = await s.run();
    const [asked] = s.handler.requests;
    expect(asked).toMatchObject({
      kind: "cloudflare-apply",
      allowDestroy: true,
      confirmPhrase: "shop",
    });
    expect(asked?.details).toContain(`CNAME ${OLD} → ${LB}`);
    expect(asked?.details).toContain(`nobody reaches shop at ${OLD}`);
    expect(outcome.applied).toBe(true);
    expect(s.records()).toEqual([`CNAME blog.${ZONE} ${LB}`, `TXT ${OLD} "mine"`]);

    // The next run finds none and asks nothing.
    await s.run();
    expect(s.handler.requests).toHaveLength(1);
  });

  it("stay during a move, which names them once, and go in a run after it", async () => {
    const s = await setup();
    const before = s.records();
    expect(await s.run(AWS, { moving: true, planOnly: true })).toEqual({ applied: false });
    expect(s.deps.reporter.text()).toBe("");
    expect(await s.run(AWS, { moving: true })).toEqual({ applied: false });
    expect(s.handler.requests).toEqual([]);
    expect(s.records()).toEqual(before);
    const said = s.deps.reporter.text();
    expect(said).toContain(`shop leaves ${OLD} during its move`);
    expect(said).toContain(`CNAME ${OLD} → ${LB}`);

    expect(await s.run()).toEqual({ applied: true });
    expect(s.records()).toEqual([]);
  });

  it("stay where they lead elsewhere, or where OpsCrew didn't write them", async () => {
    const s = await setup();
    s.zone.records.splice(0);
    s.add("A", OLD, "203.0.113.50");
    s.add("CNAME", `_abc.${OLD}`, "_xyz.acm-validations.aws");
    s.add("CNAME", `www.${OLD}`, LB, "");
    const before = s.records();
    await s.run();
    // Another deployment serves the name by now, and may use the same validation record.
    expect(s.handler.requests).toEqual([]);
    expect(s.records()).toEqual(before);
  });

  it("stop the run when their deletion is refused, before anything else changes", async () => {
    const s = await setup([false]);
    const before = s.records();
    const error = await s.run().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanRefusedError);
    expect((error as Error).message).toContain("Nothing was changed");
    expect(s.records()).toEqual(before);
  });

  it("are shown with the deletion's hash by --plan-only", async () => {
    const s = await setup();
    const planned = await s.run(AWS, { planOnly: true });
    expect(planned.pendingHash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.deps.reporter.text()).toContain(planned.pendingHash as string);
    expect(s.handler.requests).toEqual([]);
    expect(s.writes()).toEqual([]);
    await s.run();
    expect(s.handler.requests[0]?.planHash).toBe(planned.pendingHash);
  });

  it("are listed for the user where OpsCrew can't reach their zone, and the run goes on", async () => {
    const s = await setup(undefined, {});
    const outcome = await s.run(AWS, { plan: plan(NEW, "none") });
    expect(outcome).toEqual({ applied: false });
    const warned = s.deps.reporter.text();
    expect(warned).toContain(`CNAME ${OLD} → ${LB}`);
    expect(warned).toContain("at your DNS provider");
    expect(s.handler.requests).toEqual([]);
  });

  it("also go when the plan has no domain any more", async () => {
    const s = await setup();
    const none = { ...plan(), dns: { provider: "none", www: false } } as unknown as DeployPlan;
    await s.run(AWS, { plan: none });
    expect(s.records()).toEqual([]);
  });

  it("on a cloud's server go by the note of the domain the last run finished with", async () => {
    const s = await setup();
    s.add("A", OLD, SERVER.app_endpoint);
    await noteManagedDomain(s.deps.paths, plan(OLD));
    await s.run(SERVER);
    expect(s.handler.requests[0]?.details).toContain(`A ${OLD} → ${SERVER.app_endpoint}`);
    expect(s.records()).not.toContain(`A ${OLD} ${SERVER.app_endpoint}`);
    expect(s.deps.reporter.text()).not.toContain("doesn't know");
  });

  it("without that note, are said by their kind until a run finishes", async () => {
    const s = await setup();
    const said = () => s.deps.reporter.text().split("doesn't know which domain").length - 1;
    // Nothing deployed, an app without DNS records of its own, and one whose records say it.
    await s.run({});
    await s.run({ app_endpoint: "https://shop-abc.a.run.app" });
    await s.run(AWS, { plan: plan(OLD) });
    await s.run(SERVER, { planOnly: true });
    expect(said()).toBe(0);
    await s.run(SERVER);
    expect(said()).toBe(1);
    expect(s.deps.reporter.text()).toContain("an A record that leads to 203.0.113.9");
    // A plan without a domain is noted too.
    await noteManagedDomain(s.deps.paths, {
      dns: { provider: "none", www: false },
    } as unknown as DeployPlan);
    await s.run(SERVER);
    expect(said()).toBe(1);
  });

  it("stay while a record of somebody else's is at the new name", async () => {
    const s = await setup();
    s.add("A", NEW, "198.51.100.7", "");
    const before = s.records();
    for (const planOnly of [true, false]) {
      await expect(s.run(AWS, { planOnly })).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringContaining(`A ${NEW}`),
      });
    }
    expect(s.handler.requests).toEqual([]);
    expect(s.records()).toEqual(before);
  });

  it.each([
    ["mail records", "MX", "mx.example.net", ""],
    ["text", "TXT", '"v=spf1 -all"', ""],
    ["OpsCrew's record of another type", "A", "203.0.113.40", OPSCREW_MANAGED_COMMENT],
  ])(
    "stay while the new name has %s, which a CNAME can't sit beside",
    async (_, type, content, comment) => {
      const s = await setup();
      s.add(type, NEW, content, comment);
      const before = s.records();
      for (const planOnly of [true, false]) {
        await expect(s.run(AWS, { planOnly })).rejects.toMatchObject({
          code: "PHASE_PRECONDITION",
          message: expect.stringContaining(NEW),
        });
      }
      expect(s.handler.requests).toEqual([]);
      expect(s.records()).toEqual(before);
    },
  );

  it("go when what is at the new name is OpsCrew's, or leads to the app already", async () => {
    for (const comment of [OPSCREW_MANAGED_COMMENT, ""]) {
      const s = await setup();
      s.add("CNAME", NEW, LB, comment);
      expect((await s.run()).applied).toBe(true);
    }
    // An address can sit beside mail and text records.
    const s = await setup();
    s.add("A", OLD, SERVER.app_endpoint);
    await noteManagedDomain(s.deps.paths, plan(OLD));
    s.add("TXT", NEW, '"mine"', "");
    expect((await s.run(SERVER)).applied).toBe(true);
  });

  it("keep their validation records while anything else is at the name, and say so", async () => {
    const s = await setup();
    s.zone.records.splice(1);
    s.add("A", OLD, "198.51.100.7", "");
    s.add("A", `www.${OLD}`, "203.0.113.9");
    await s.run({ ...AWS, app_endpoint: "203.0.113.9" });
    expect(s.handler.requests[0]?.details).not.toContain("_abc");
    expect(s.records()).toContain(`CNAME _abc.${OLD} _xyz.acm-validations.aws`);
    expect(s.records()).not.toContain(`A www.${OLD} 203.0.113.9`);
    expect(s.deps.reporter.text()).toContain(`Kept the validation records CNAME _abc.${OLD}`);
  });

  it("say where the record is that keeps the validation records", async () => {
    const s = await setup();
    s.add("CNAME", `_def.www.${OLD}`, "_uvw.acm-validations.aws");
    s.add("A", `www.${OLD}`, "198.51.100.7", "");
    const www = { name: `_def.www.${OLD}.`, value: "_uvw.acm-validations.aws." };
    await s.run({ ...AWS, acm_validation_records: [...AWS.acm_validation_records, www] });
    expect(s.records()).toContain(`CNAME _def.www.${OLD} _uvw.acm-validations.aws`);
    expect(s.deps.reporter.text()).toContain(`what is at www.${OLD} now (A www.${OLD} → `);
  });

  it("say what a script approves with when their deletion is refused", async () => {
    const s = await setup([false]);
    const error = (await s.run().catch((e: unknown) => e)) as PlanRefusedError;
    const hash = s.handler.requests[0]?.planHash;
    expect(error.hint).toContain(`--approve ${hash} --confirm shop`);
  });
});
