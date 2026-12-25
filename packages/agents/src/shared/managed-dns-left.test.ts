import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { fakeManagedZone } from "./__fixtures__/cloudflare-zone";
import { PlanRefusedError } from "./approvals";
import { earlierRecords, removeEarlierDns } from "./managed-dns-left";

const ZONE = "example.com";
const OLD = `shop.${ZONE}`;
const NEW = `store.${ZONE}`;
const LB = "lb-1.eu-central-1.elb.amazonaws.com";

/** What an apply for the domain before left in the state. */
const AWS = {
  acm_validation_records: [{ name: `_abc.${OLD}.`, value: "_xyz.acm-validations.aws." }],
  app_endpoint: LB,
};

const plan = (domain: string | undefined = NEW, url?: string, provider = "cloudflare") =>
  ({
    app: { name: "shop" },
    dns: { provider, www: false, ...(domain === undefined ? {} : { domain }) },
    deployment: url === undefined ? {} : { url },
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
    options: { plan?: DeployPlan; planOnly?: boolean } = {},
  ) =>
    removeEarlierDns(deps, {
      plan: options.plan ?? plan(),
      provider: "AWS",
      outputs,
      planOnly: options.planOnly === true,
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
    const server = { app_endpoint: "203.0.113.9" };
    expect(earlierRecords(plan(), server)).toBeUndefined();
    const left = earlierRecords(plan(NEW, `https://${OLD}`), server);
    expect(left?.domain).toBe(OLD);
    expect(left?.records).toContainEqual(
      expect.objectContaining({ type: "A", name: OLD, content: "203.0.113.9" }),
    );
    // The cloud's own address is no domain of the user's.
    const run = { app_endpoint: "https://shop-abc.a.run.app" };
    expect(earlierRecords(plan(NEW, "https://shop-abc.a.run.app"), run)).toBeUndefined();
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
    const outcome = await s.run(AWS, { plan: plan(NEW, undefined, "none") });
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
});
