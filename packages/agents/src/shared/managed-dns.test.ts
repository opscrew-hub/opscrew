import { CloudflareClient, OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { fakeCloudflareAccounts } from "@opscrew/connector-cloudflare/testing";
import { OpsCrewError } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { PlanRefusedError } from "./approvals";
import {
  applyManagedDns,
  appRecord,
  approveManagedDns,
  describeManagedDns,
  type ManagedDnsRecord,
  planChangesNothing,
  planManagedDns,
  requireManagedZone,
  syncManagedDns,
} from "./managed-dns";

const TOKEN = fakeSecret("cloudflare-token", "managed-dns");
const ZONE = "example.com";
const DOMAIN = `shop.${ZONE}`;
const APP = "shop";
const COMMAND = "opscrew provision";

function setup() {
  const fake = fakeCloudflareAccounts({
    accounts: [{ name: "Main", token: TOKEN }],
    zones: [{ name: ZONE, account: "Main" }],
  });
  const zone = fake.zone(ZONE, "Main");
  const client = new CloudflareClient({ token: TOKEN, fetch: fake.fetch, sleep: async () => {} });
  return { fake, zone, client, managed: { client, zoneId: zone.id, zoneName: ZONE } };
}

const VALIDATION: ManagedDnsRecord = {
  type: "CNAME",
  name: `_abc.${DOMAIN}.`,
  content: "_xyz.acm-validations.aws.",
  purpose: "ACM checks it.",
};
const APP_RECORD = appRecord(DOMAIN, "lb-1.eu-west-1.elb.amazonaws.com", "Points it at the app.");

const writes = (calls: { method: string }[]) =>
  calls.filter((call) => call.method !== "GET").map((call) => call.method);

describe("appRecord", () => {
  it("points the domain with an A, an AAAA or a CNAME, from an address or a URL", () => {
    expect(appRecord(DOMAIN, "203.0.113.9", "x")).toMatchObject({
      type: "A",
      content: "203.0.113.9",
    });
    expect(appRecord(DOMAIN, "2001:db8::9", "x")).toMatchObject({ type: "AAAA" });
    expect(appRecord(DOMAIN, "https://shop-abc.a.run.app/", "x")).toMatchObject({
      type: "CNAME",
      content: "shop-abc.a.run.app",
    });
  });
});

describe("planManagedDns", () => {
  it("creates what is missing, keeps what is there and changes only OpsCrew's own records", async () => {
    const { fake, zone, client } = setup();
    fake.addRecord(zone, {
      type: "CNAME",
      name: `_abc.${DOMAIN}`,
      content: "_xyz.acm-validations.aws",
    });
    const old = fake.addRecord(zone, {
      type: "CNAME",
      name: DOMAIN,
      content: "old-lb.elb.amazonaws.com",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const plan = await planManagedDns(client, {
      app: APP,
      zoneId: zone.id,
      records: [APP_RECORD, VALIDATION],
      command: COMMAND,
    });
    expect(plan.records.map((r) => [r.change, r.type, r.name])).toEqual([
      ["in-place", "CNAME", `_abc.${DOMAIN}`],
      ["update", "CNAME", DOMAIN],
    ]);
    expect(plan.records[1]?.existing).toEqual({ id: old.id, content: old.content });
    expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stops on a record OpsCrew did not create where the app needs its own, naming it", async () => {
    const { fake, zone, client } = setup();
    fake.addRecord(zone, { type: "A", name: DOMAIN, content: "198.51.100.4" });
    const error = await planManagedDns(client, {
      app: APP,
      zoneId: zone.id,
      records: [APP_RECORD],
      command: COMMAND,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain(`A ${DOMAIN}`);
    expect((error as OpsCrewError).message).toContain("Nothing in Cloudflare was changed");
  });

  it("never suggests deleting the mail or text records a CNAME can't sit beside (an apex with MX)", async () => {
    const { fake, zone, client } = setup();
    fake.addRecord(zone, {
      type: "MX",
      name: ZONE,
      content: "mx.mail.example.net",
      priority: 10,
    });
    fake.addRecord(zone, { type: "TXT", name: ZONE, content: '"v=spf1 -all"' });
    const error = (await planManagedDns(client, {
      app: APP,
      zoneId: zone.id,
      records: [appRecord(ZONE, "lb-1.eu-west-1.elb.amazonaws.com", "x")],
      command: COMMAND,
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.message).toContain(`MX ${ZONE}`);
    expect(error.message).toContain(`TXT ${ZONE}`);
    expect(error.message).toContain("Keep them");
    expect(`${error.message} ${error.hint}`).not.toMatch(/[Dd]elete/);
    expect(error.hint).toContain("opscrew dns --domain");
  });

  it("names OpsCrew's own record of another type from an earlier target, and an AAAA beside a new A blocks without deleting", async () => {
    const { fake, zone, client } = setup();
    fake.addRecord(zone, {
      type: "AAAA",
      name: DOMAIN,
      content: "2001:db8::7",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const error = (await planManagedDns(client, {
      app: APP,
      zoneId: zone.id,
      records: [appRecord(DOMAIN, "203.0.113.9", "x")],
      command: COMMAND,
    }).catch((e: unknown) => e)) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.message).toContain(
      `OpsCrew's own AAAA record at ${DOMAIN} from an earlier target`,
    );
    expect(error.message).not.toContain("did not create");
    expect(writes(fake.calls)).toEqual([]);
  });
});

describe("planChangesNothing", () => {
  const empty = { changes: [], moves: [] };
  it("counts an output the plan changes as something to apply", () => {
    expect(planChangesNothing({ ...empty, planJson: {} })).toBe(true);
    expect(
      planChangesNothing({
        ...empty,
        planJson: { output_changes: { app_endpoint: { actions: ["no-op"] } } },
      }),
    ).toBe(true);
    expect(
      planChangesNothing({
        ...empty,
        planJson: { output_changes: { app_endpoint: { actions: ["create"] } } },
      }),
    ).toBe(false);
  });
});

describe("applyManagedDns", () => {
  it("writes exactly the records the plan names, DNS only, after a cloudflare-apply approval of its hash", async () => {
    const { zone, managed } = setup();
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ approvalHandler: handler });

    const outcome = await applyManagedDns(deps, managed, {
      app: APP,
      records: [VALIDATION, APP_RECORD],
      planOnly: false,
      command: COMMAND,
      phase: "provision",
    });

    expect(outcome.applied).toBe(true);
    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({
      kind: "cloudflare-apply",
      planHash: outcome.plan?.planHash,
    });
    expect(handler.requests[0]?.allowDestroy).toBeUndefined();
    expect(handler.requests[0]?.details).toContain(
      `CNAME ${DOMAIN} → lb-1.eu-west-1.elb.amazonaws.com`,
    );
    expect(
      zone.records.map((r) => [r.type, r.name, r.content, r.proxied, r.comment]).sort(),
    ).toEqual(
      [
        ["CNAME", `_abc.${DOMAIN}`, "_xyz.acm-validations.aws", false, OPSCREW_MANAGED_COMMENT],
        ["CNAME", DOMAIN, "lb-1.eu-west-1.elb.amazonaws.com", false, OPSCREW_MANAGED_COMMENT],
      ].sort(),
    );
    expect(
      deps.audit.entries.find((e) => e.action === "cloudflare dns records written"),
    ).toMatchObject({
      kind: "provider-call",
      target: outcome.plan?.planHash,
      decision: "approved",
    });
  });

  it("writes nothing when the plan's hash is not approved", async () => {
    const { fake, zone, managed } = setup();
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler([false]),
    });
    const error = await applyManagedDns(deps, managed, {
      app: APP,
      records: [VALIDATION, APP_RECORD],
      planOnly: false,
      command: COMMAND,
      phase: "provision",
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PlanRefusedError);
    expect((error as PlanRefusedError).hint).toMatch(/--approve [0-9a-f]{64}/);
    expect(zone.records).toEqual([]);
    expect(writes(fake.calls)).toEqual([]);
  });

  it("writes nothing when the zone changed between the plan and its approval", async () => {
    const { fake, zone, managed } = setup();
    const deps = await createTestPhaseDeps({
      approvalHandler: new ScriptedApprovalHandler(() => {
        fake.addRecord(zone, {
          type: "CNAME",
          name: DOMAIN,
          content: "elsewhere.example.net",
          comment: OPSCREW_MANAGED_COMMENT,
        });
        return true;
      }),
    });
    const error = await applyManagedDns(deps, managed, {
      app: APP,
      records: [APP_RECORD],
      planOnly: false,
      command: COMMAND,
      phase: "provision",
    }).catch((e: unknown) => e);
    expect((error as OpsCrewError).code).toBe("PLAN_HASH_MISMATCH");
    expect(writes(fake.calls)).toEqual([]);
  });

  it("only shows the plan with planOnly, and asks nothing when every record is in place", async () => {
    const { fake, zone, managed } = setup();
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const input = {
      app: APP,
      records: [APP_RECORD],
      command: COMMAND,
      phase: "provision" as const,
    };
    const shown = await applyManagedDns(deps, managed, { ...input, planOnly: true });
    expect(shown.pendingHash).toBe(shown.plan?.planHash);
    expect(writes(fake.calls)).toEqual([]);

    fake.addRecord(zone, {
      type: "CNAME",
      name: DOMAIN,
      content: "lb-1.eu-west-1.elb.amazonaws.com",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const again = await applyManagedDns(deps, managed, { ...input, planOnly: false });
    expect(again).toMatchObject({ applied: false });
    expect(handler.requests).toEqual([]);
  });

  it("keeps a TXT verification ID out of the plan's text, and writes it quoted", async () => {
    const { zone, managed } = setup();
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    await applyManagedDns(deps, managed, {
      app: APP,
      records: [
        {
          type: "TXT",
          name: `asuid.${DOMAIN}`,
          content: "VERIFICATION-ID-1",
          purpose: "Azure checks it.",
          hideContent: true,
        },
      ],
      planOnly: false,
      command: COMMAND,
      phase: "provision",
    });
    expect(handler.requests[0]?.details).toContain(`TXT asuid.${DOMAIN}`);
    expect(handler.requests[0]?.details).not.toContain("VERIFICATION-ID-1");
    expect(zone.records[0]?.content).toBe('"VERIFICATION-ID-1"');
  });
});

describe("a move to a cloud (feature 104)", () => {
  const own = (type: string, name: string, content: string, proxied = false) => ({
    type,
    name,
    content,
    proxied,
    comment: OPSCREW_MANAGED_COMMENT,
  });
  const plan = { app: { name: APP }, dns: { provider: "cloudflare", domain: DOMAIN } } as never;
  const held = {
    plan,
    provider: "AWS",
    validation: [VALIDATION],
    address: "lb-1.eu-west-1.elb.amazonaws.com",
    noAddress: "",
    planOnly: false,
    hold: { issuer: "amazon.com" },
  };

  it("writes only what proves the domain, and gives back what would send visitors there", async () => {
    const { fake, zone, managed } = setup();
    fake.addRecord(zone, own("A", DOMAIN, "198.51.100.7", true));
    const deps = await createTestPhaseDeps({ approvalHandler: new ScriptedApprovalHandler() });
    const outcome = await syncManagedDns(deps, { ...held, zone: managed });
    expect(zone.records.map(({ type, name }) => `${type} ${name}`)).toEqual([
      `A ${DOMAIN}`,
      `CNAME _abc.${DOMAIN}`,
    ]);
    expect(outcome.held).toMatchObject([{ type: "CNAME", name: DOMAIN }]);
    // The same run again asks nothing.
    const again = await syncManagedDns(deps, { ...held, zone: managed });
    expect(again).toMatchObject({ applied: false, held: outcome.held });
    expect(again.pendingHash).toBeUndefined();
  });

  it("lets the cloud's authority issue where the old server's records name another one", async () => {
    const { fake, zone, client, managed } = setup();
    fake.addRecord(zone, own("A", DOMAIN, "198.51.100.7"));
    const deps = await createTestPhaseDeps({ approvalHandler: new ScriptedApprovalHandler() });
    const caa = { flags: 0, tag: "issue", value: "letsencrypt.org" };
    await client.createZoneRecords(zone.id, [{ type: "CAA", name: DOMAIN, data: caa, ttl: 1 }]);
    await syncManagedDns(deps, { ...held, zone: managed });
    const issuers = zone.records.filter(({ type }) => type === "CAA");
    expect(issuers).toHaveLength(2);
    expect(JSON.stringify(issuers)).toContain("amazon.com");
  });

  it("puts the app's record in the place of the old side's in one step, once it is time", async () => {
    const { fake, zone, client, managed } = setup();
    const old = [
      fake.addRecord(zone, own("A", DOMAIN, "198.51.100.7", true)),
      fake.addRecord(zone, own("AAAA", DOMAIN, "2001:db8::7", true)),
    ];
    const handler = new ScriptedApprovalHandler();
    const deps = await createTestPhaseDeps({ approvalHandler: handler });
    const request = { app: APP, records: [APP_RECORD], planOnly: false, command: COMMAND };
    const { write } = await approveManagedDns(deps, managed, {
      ...request,
      phase: "retarget",
      takesOver: true,
    });
    expect(handler.requests[0]?.details).toContain("In the place of OpsCrew's A → 198.51.100.7");
    expect(zone.records).toHaveLength(2);
    fake.calls.length = 0;
    await write?.();
    expect(writes(fake.calls)).toEqual(["POST"]);
    expect(zone.records.map(({ type, content }) => [type, content])).toEqual([
      ["CNAME", "lb-1.eu-west-1.elb.amazonaws.com"],
    ]);
    // Never with an id that the old side's infrastructure would delete.
    expect(old.map(({ id }) => id)).not.toContain(zone.records[0]?.id);
    // Without it, OpsCrew's own record of another type still stops a provision.
    await expect(
      planManagedDns(client, {
        ...request,
        zoneId: zone.id,
        records: [{ ...APP_RECORD, type: "A", content: "203.0.113.9" }],
      }),
    ).rejects.toThrow("OpsCrew's own CNAME record");
  });

  it("puts a server's two addresses in the place of the cloud's one alias, proxied or not", async () => {
    const { fake, zone, client, managed } = setup();
    const deps = await createTestPhaseDeps({ approvalHandler: new ScriptedApprovalHandler() });
    fake.addRecord(zone, own("CNAME", DOMAIN, "lb-1.eu-west-1.elb.amazonaws.com"));
    const at = { name: DOMAIN, purpose: "x", proxied: true };
    const input = {
      app: APP,
      records: [
        { ...at, type: "A", content: "198.51.100.9" },
        { ...at, type: "AAAA", content: "2001:db8::9" },
      ],
      planOnly: false,
      command: COMMAND,
      phase: "retarget",
      takesOver: true,
    } as const;
    const { write, plan } = await approveManagedDns(deps, managed, input);
    expect(describeManagedDns(plan as never, ZONE)).toContain("(behind Cloudflare's proxy)");
    expect(describeManagedDns(plan as never, ZONE)).not.toContain("Every record is DNS only");
    fake.calls.length = 0;
    await write?.();
    expect(writes(fake.calls)).toEqual(["POST"]);
    expect(zone.records.map(({ type, content, proxied }) => [type, content, proxied])).toEqual([
      ["A", "198.51.100.9", true],
      ["AAAA", "2001:db8::9", true],
    ]);
    // Both are there now: neither is in the other's way.
    const again = await planManagedDns(client, { ...input, zoneId: zone.id });
    expect(again.records.map(({ change }) => change)).toEqual(["in-place", "in-place"]);
  });

  it("writes nothing over a record of the user's, nor one that changed since the approval", async () => {
    const { fake, zone, managed } = setup();
    const deps = await createTestPhaseDeps({ approvalHandler: new ScriptedApprovalHandler() });
    const input = {
      app: APP,
      records: [APP_RECORD],
      planOnly: false,
      command: COMMAND,
      phase: "retarget",
      takesOver: true,
    } as const;
    const old = fake.addRecord(zone, own("A", DOMAIN, "198.51.100.7"));
    const { write } = await approveManagedDns(deps, managed, input);
    old.content = "198.51.100.8";
    await expect(write?.()).rejects.toThrow("changed since the records plan");
    old.comment = null;
    await expect(approveManagedDns(deps, managed, input)).rejects.toThrow("OpsCrew did not create");
    expect(zone.records).toHaveLength(1);
  });
});

describe("requireManagedZone and syncManagedDns", () => {
  const plan = { app: { name: APP }, dns: { provider: "cloudflare", domain: DOMAIN } } as const;

  it("stops in plain words when the domain is on Cloudflare and there is no zone", () => {
    expect(() => requireManagedZone(plan as never, undefined, "AWS")).toThrow(
      /on Cloudflare, but OpsCrew has no access to its Cloudflare zone/,
    );
    expect(() =>
      requireManagedZone({ dns: { provider: "none", domain: DOMAIN } } as never, undefined, "AWS"),
    ).not.toThrow();
  });

  it("says plainly when there is no address to point the domain at", async () => {
    const { managed } = setup();
    const deps = await createTestPhaseDeps();
    const outcome = await syncManagedDns(deps, {
      plan: plan as never,
      provider: "AWS",
      zone: managed,
      validation: [VALIDATION],
      address: undefined,
      noAddress: "No address for the domain.",
      planOnly: false,
    });
    expect(outcome.records.map((r) => r.type)).toEqual(["CNAME"]);
    expect(deps.reporter.lines).toContainEqual({
      level: "warn",
      message: "No address for the domain.",
    });
  });

  it("lists the records to create by hand when the domain's DNS is elsewhere", async () => {
    const deps = await createTestPhaseDeps();
    await syncManagedDns(deps, {
      plan: { app: { name: APP }, dns: { provider: "none", domain: DOMAIN } } as never,
      provider: "AWS",
      zone: undefined,
      validation: [VALIDATION],
      address: "lb-1.eu-west-1.elb.amazonaws.com",
      noAddress: "",
      planOnly: false,
    });
    const warn = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warn).toContain("create these records at your DNS provider yourself");
    expect(warn).toContain(`CNAME ${DOMAIN} → lb-1.eu-west-1.elb.amazonaws.com`);
  });
});
