import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { IacEngine } from "@opscrew/contracts";
import { canonicalJson, OpsCrewError, sha256Hex } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, ScriptedApprovalHandler } from "../testing";
import { fakeManagedZone } from "./__fixtures__/cloudflare-zone";
import { PlanRefusedError } from "./approvals";
import { appRecord, type ManagedDnsRecord } from "./managed-dns";
import {
  outputsBeforeDestroy,
  planManagedDnsDeletion,
  removeManagedDns,
  writtenRecords,
} from "./managed-dns-removal";

const ZONE = "example.com";
const DOMAIN = `shop.${ZONE}`;
const APP = "shop";
const VALIDATION = `_abc.${DOMAIN}`;
const IP = "34.120.0.10";
const TARGET = "_xyz.acm-validations.aws";

const RECORDS: ManagedDnsRecord[] = [
  { type: "CNAME", name: `${VALIDATION}.`, content: `${TARGET}.`, purpose: "x" },
  appRecord(DOMAIN, IP, "x"),
];

const plan = (provider = "cloudflare", domain: string | null = DOMAIN) =>
  ({
    app: { name: APP },
    dns: { provider, ...(domain === null ? {} : { domain }) },
    infra: { dir: "infra" },
  }) as unknown as DeployPlan;

type Zone = ReturnType<typeof fakeManagedZone>;

/** A zone with OpsCrew's two records for the app, and records OpsCrew must never delete. */
function withRecords(zoneName = ZONE) {
  const cf = fakeManagedZone(zoneName);
  const { fake, zone } = cf;
  const app = fake.addRecord(zone, {
    type: "A",
    name: DOMAIN,
    content: IP,
    comment: OPSCREW_MANAGED_COMMENT,
  });
  const validation = fake.addRecord(zone, {
    type: "CNAME",
    name: VALIDATION,
    content: TARGET,
    comment: OPSCREW_MANAGED_COMMENT,
  });
  // The user's own TXT at the domain, OpsCrew's CAA there (another type) and OpsCrew's record of
  // another name: they stay.
  fake.addRecord(zone, { type: "TXT", name: DOMAIN, content: '"the user\'s own"' });
  fake.addRecord(zone, {
    type: "CAA",
    name: DOMAIN,
    data: { flags: 0, tag: "issue", value: "letsencrypt.org" },
    comment: OPSCREW_MANAGED_COMMENT,
  });
  fake.addRecord(zone, {
    type: "A",
    name: `blog.${ZONE}`,
    content: IP,
    comment: OPSCREW_MANAGED_COMMENT,
  });
  return { ...cf, app, validation };
}

async function depsFor(cf: Zone, answers?: boolean[]) {
  const handler = new ScriptedApprovalHandler(answers);
  const deps = await createTestPhaseDeps({
    approvalHandler: handler,
    env: { CLOUDFLARE_API_TOKEN: cf.token },
  });
  deps.fetch = cf.fake.fetch;
  return { deps, handler };
}

const remaining = (cf: Zone) =>
  cf.zone.records.map((record) => `${record.type} ${record.name} ${record.content}`).sort();

const deletes = (cf: Zone) => cf.fake.calls.filter((call) => call.method === "DELETE");

const remove = (
  deps: Parameters<typeof removeManagedDns>[0],
  records = RECORDS,
  provider = "AWS",
) => removeManagedDns(deps, { plan: plan(), provider, domain: DOMAIN, records });

describe("outputsBeforeDestroy", () => {
  it("reads the outputs also when the plan has no domain any more", async () => {
    const deps = await createTestPhaseDeps();
    const engine = { output: async () => ({ alb_ip: IP }) } as Pick<IacEngine, "output">;
    expect(await outputsBeforeDestroy(deps, engine, plan("cloudflare", null))).toEqual({
      alb_ip: IP,
    });
  });

  it("stops before anything is deleted when the outputs can't be read, saying what to do", async () => {
    const deps = await createTestPhaseDeps();
    const engine = {
      output: async () => {
        throw new Error("state locked");
      },
    } as Pick<IacEngine, "output">;
    const error = (await outputsBeforeDestroy(deps, engine, plan()).catch(
      (e: unknown) => e,
    )) as OpsCrewError;
    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("ENGINE_FAILED");
    expect(error.message).toContain("state locked");
    expect(error.message).toContain("Nothing was changed");
    expect(error.hint).toContain("opscrew destroy");
  });
});

describe("writtenRecords", () => {
  it("builds the validation records by name and value, and the domain's record from the address", () => {
    const outputs = { acm_validation_records: [{ name: `${VALIDATION}.`, value: `${TARGET}.` }] };
    expect(
      writtenRecords(plan(), outputs, {
        validation: "acm_validation_records",
        type: "CNAME",
        address: IP,
      }).records.map((r) => [r.type, r.name, r.content]),
    ).toEqual([
      ["CNAME", `${VALIDATION}.`, `${TARGET}.`],
      ["A", DOMAIN, IP],
    ]);
  });

  it("has the www name's record too, where the deployment wrote one", () => {
    const input = { validation: "acm_validation_records", type: "CNAME" as const, address: TARGET };
    expect(
      writtenRecords(plan(), {}, { ...input, www: true }).records.map((r) => [r.type, r.name]),
    ).toEqual([
      ["CNAME", DOMAIN],
      ["CNAME", `www.${DOMAIN}`],
    ]);
  });

  it("has no domain record without an address", () => {
    expect(
      writtenRecords(
        plan(),
        {},
        { validation: "acm_validation_records", type: "CNAME", address: undefined },
      ),
    ).toEqual({ domain: DOMAIN, fromPlan: true, records: [] });
  });

  it("prefers the validation name of the plan's domain, else the shortest, never an empty one", () => {
    const outputs = {
      acm_validation_records: [
        { name: "_a.www.shop.example.com.", value: "_x.acm-validations.aws." },
        { name: "_b.shop.example.com.", value: "_y.acm-validations.aws." },
        { name: "_c.", value: "_z.acm-validations.aws." },
      ],
    };
    const input = { validation: "acm_validation_records", type: "CNAME" as const, address: IP };
    expect(writtenRecords(plan("cloudflare", "www.shop.example.com"), outputs, input).domain).toBe(
      "www.shop.example.com",
    );
    expect(writtenRecords(plan("cloudflare", "other.example.org"), outputs, input).domain).toBe(
      DOMAIN,
    );
    const only = { acm_validation_records: [{ name: "_c.", value: "_z." }] };
    expect(writtenRecords(plan(), only, input).domain).toBe(DOMAIN);
    expect(writtenRecords(plan(), {}, input).fromPlan).toBe(true);
  });

  it("without validation records, takes the domain deployed last before the plan's", () => {
    const input = { validation: "acm_validation_records", type: "CNAME" as const, address: IP };
    const written = writtenRecords(plan("none", null), {}, input, "old.example.com");
    expect(written).toMatchObject({ domain: "old.example.com", records: [{ type: "A" }] });
    expect(written.fromPlan).toBeUndefined();
    expect(writtenRecords(plan(), {}, input, "old.example.com").domain).toBe("old.example.com");
    // The last run's plan had none, or no run noted one.
    expect(writtenRecords(plan(), {}, input, null).fromPlan).toBe(true);
    const outputs = { acm_validation_records: [{ name: `${VALIDATION}.`, value: `${TARGET}.` }] };
    expect(writtenRecords(plan(), outputs, input, "old.example.com").domain).toBe(DOMAIN);
  });

  it("takes the domain from the validation records' names, whatever the plan says now", () => {
    const outputs = {
      asuid_validation_records: [{ name: "asuid.old.example.com", value: "ID" }],
      acme_validation_records: [{ name: "_acme-challenge.old.example.com.", value: "t.goog." }],
    };
    for (const [validation, type] of [
      ["asuid_validation_records", "TXT"],
      ["acme_validation_records", "CNAME"],
    ] as const) {
      const written = writtenRecords(plan("none", null), outputs, {
        validation,
        type,
        address: IP,
      });
      expect(written.domain).toBe("old.example.com");
      expect(written.records.at(-1)).toMatchObject({ type: "A", name: "old.example.com" });
    }
  });
});

describe("planManagedDnsDeletion", () => {
  it("lists only OpsCrew's records with the same type, name and content, by id, hashed", async () => {
    const cf = withRecords();
    const deletion = await planManagedDnsDeletion(cf.managed.client as never, {
      app: APP,
      zoneId: cf.zone.id,
      records: RECORDS,
    });
    const records = [
      { id: cf.app.id, type: "A", name: DOMAIN },
      { id: cf.validation.id, type: "CNAME", name: VALIDATION },
    ].sort((x, y) => x.id.localeCompare(y.id));
    const body = { action: "delete-managed-dns-records", app: APP, zoneId: cf.zone.id, records };
    expect(deletion).toMatchObject({ ...body, planHash: sha256Hex(canonicalJson(body)) });
  });
});

describe("removeManagedDns", () => {
  it("deletes exactly this deployment's records after a cloudflare-apply approval with allowDestroy and the app's name", async () => {
    const cf = withRecords();
    const { deps, handler } = await depsFor(cf);

    const { deletion } = await remove(deps, RECORDS, "Google Cloud");

    expect(handler.requests).toHaveLength(1);
    expect(handler.requests[0]).toMatchObject({
      kind: "cloudflare-apply",
      planHash: deletion?.planHash,
      allowDestroy: true,
      confirmPhrase: APP,
    });
    expect(handler.requests[0]?.details).toContain(`A ${DOMAIN} → ${IP}`);
    expect(handler.requests[0]?.details).toContain(`CNAME ${VALIDATION} → ${TARGET}`);
    expect(handler.requests[0]?.details).toContain("another customer");
    // Another deployment's A at the domain (another address) stays.
    expect(remaining(cf)).toEqual([
      `A blog.${ZONE} ${IP}`,
      `CAA ${DOMAIN} `,
      `TXT ${DOMAIN} "the user's own"`,
    ]);
    expect(
      deletes(cf)
        .map((call) => call.path)
        .sort(),
    ).toEqual(
      [cf.app.id, cf.validation.id].map((id) => `/zones/${cf.zone.id}/dns_records/${id}`).sort(),
    );
    const entries = deps.audit.entries.filter((e) => e.action === "cloudflare dns record deleted");
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: "provider-call",
      target: deletion?.planHash,
      decision: "approved",
    });
    expect(JSON.stringify([deps.reporter.lines, deps.audit.entries])).not.toContain(cf.token);
  });

  it("keeps OpsCrew's record at the domain when the outputs give no address, and asks nothing", async () => {
    const cf = fakeManagedZone(ZONE);
    cf.fake.addRecord(cf.zone, {
      type: "A",
      name: DOMAIN,
      content: IP,
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps, handler } = await depsFor(cf);
    const { records } = writtenRecords(
      plan(),
      {},
      {
        validation: "acme_validation_records",
        type: "CNAME",
        address: undefined,
      },
    );

    expect(await remove(deps, records)).toEqual({});

    expect(handler.requests).toEqual([]);
    expect(deletes(cf)).toEqual([]);
  });

  it("keeps a record without OpsCrew's comment with the same content", async () => {
    const cf = fakeManagedZone(ZONE);
    cf.fake.addRecord(cf.zone, { type: "A", name: DOMAIN, content: IP });
    const { deps, handler } = await depsFor(cf);

    expect(await remove(deps, [appRecord(DOMAIN, IP, "x")])).toEqual({});

    expect(handler.requests).toEqual([]);
    expect(remaining(cf)).toEqual([`A ${DOMAIN} ${IP}`]);
  });

  it("at the zone's root, deletes the root record in place of the domain's record", async () => {
    const cf = fakeManagedZone(ZONE);
    const root = cf.fake.addRecord(cf.zone, {
      type: "A",
      name: ZONE,
      content: "20.1.2.3",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await depsFor(cf);

    const { deletion } = await removeManagedDns(deps, {
      plan: plan("cloudflare", ZONE),
      domain: ZONE,
      provider: "Azure",
      records: [appRecord(ZONE, "app.azurecontainerapps.io", "x")],
      rootRecord: appRecord(ZONE, "20.1.2.3", "x"),
    });

    expect(deletion?.records.map((r) => r.id)).toEqual([root.id]);
    expect(remaining(cf)).toEqual([]);
  });

  it("deletes nothing when the approval is refused, and lists the records to delete by hand", async () => {
    const cf = withRecords();
    const { deps } = await depsFor(cf, [false]);
    const before = remaining(cf);

    const error = (await remove(deps).catch((e: unknown) => e)) as OpsCrewError;

    expect(error).toBeInstanceOf(PlanRefusedError);
    expect(error.message).toContain("Nothing in Cloudflare was changed");
    expect(error.hint).toContain(`A ${DOMAIN} → ${IP}`);
    expect(error.hint).toContain(`CNAME ${VALIDATION} → ${TARGET}`);
    expect(error.hint).toContain("Cloudflare dashboard");
    expect(deletes(cf)).toEqual([]);
    expect(remaining(cf)).toEqual(before);
  });

  it("deletes nothing when the zone changed after the approval (PLAN_HASH_MISMATCH)", async () => {
    const cf = withRecords();
    const handler = new ScriptedApprovalHandler(() => {
      // The zone changes while the user approves: OpsCrew's record is deleted by someone else.
      cf.zone.records.splice(
        cf.zone.records.findIndex((record) => record.id === cf.validation.id),
        1,
      );
      return true;
    });
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      env: { CLOUDFLARE_API_TOKEN: cf.token },
    });
    deps.fetch = cf.fake.fetch;

    const error = (await remove(deps).catch((e: unknown) => e)) as OpsCrewError;

    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("PLAN_HASH_MISMATCH");
    expect(error.hint).toContain(`A ${DOMAIN}`);
    expect(deletes(cf)).toEqual([]);
    expect(deps.audit.entries.some((e) => e.action === "cloudflare dns record deleted")).toBe(
      false,
    );
  });

  it("when Cloudflare refuses a deletion part-way, records what went and lists the records left", async () => {
    const cf = withRecords();
    const { deps } = await depsFor(cf);
    let sent = 0;
    deps.fetch = async (url, init) => {
      if (init?.method === "DELETE" && ++sent === 2) {
        return new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: "Authentication error" }],
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        );
      }
      return cf.fake.fetch(url, init);
    };
    const deletion = await planManagedDnsDeletion(cf.managed.client as never, {
      app: APP,
      zoneId: cf.zone.id,
      records: RECORDS,
    });
    const [first, second] = deletion?.found ?? [];

    const error = (await remove(deps).catch((e: unknown) => e)) as OpsCrewError;

    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.message).toContain("Cloudflare");
    // The record that went is not listed; the one left is.
    expect(error.hint).toContain(`${second?.type} ${second?.name.replace(/\.$/, "")}`);
    expect(error.hint).not.toContain(`${first?.type} ${first?.name.replace(/\.$/, "")}`);
    const entries = deps.audit.entries.filter((e) => e.action === "cloudflare dns record deleted");
    expect(entries).toHaveLength(1);
    expect(JSON.stringify([error.message, error.hint])).not.toContain(cf.token);
  });

  it("without a token, deletes nothing and lists the exact records to delete by hand, saying why", async () => {
    const cf = withRecords();
    const deps = await createTestPhaseDeps();

    const { deletion, left } = await remove(deps, RECORDS, "Google Cloud");

    expect(deletion).toBeUndefined();
    expect(left).toContain(`CNAME ${VALIDATION} → ${TARGET}; A ${DOMAIN} → ${IP}`);
    expect(left).toContain("Managed by OpsCrew");
    expect(left).toContain("another customer");
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain("CLOUDFLARE_API_TOKEN is not set");
    expect(warning).toContain(`A ${DOMAIN} → ${IP}`);
    expect(cf.fake.calls).toEqual([]);
  });

  it("lists a hidden TXT record without its content, and a Container App name as one another customer may be given", async () => {
    const deps = await createTestPhaseDeps();

    const { left } = await removeManagedDns(deps, {
      plan: plan(),
      provider: "Azure",
      domain: DOMAIN,
      records: [
        {
          type: "TXT",
          name: `asuid.${DOMAIN}`,
          content: "VERIFICATION-ID",
          purpose: "x",
          hideContent: true,
        },
        appRecord(DOMAIN, "app.azurecontainerapps.io", "x"),
      ],
    });

    expect(left).toContain(`TXT asuid.${DOMAIN};`);
    expect(left).not.toContain("VERIFICATION-ID");
    expect(left).toContain("another customer");
  });

  it("with no zone for the domain, deletes nothing and lists the records to delete by hand", async () => {
    const cf = fakeManagedZone("other.example");
    const { deps, handler } = await depsFor(cf);

    const { left } = await remove(deps);

    expect(left).toContain(`A ${DOMAIN} → ${IP}`);
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain(`no zone for ${DOMAIN}`);
    expect(handler.requests).toEqual([]);
    expect(deletes(cf)).toEqual([]);
  });

  it("with the DNS elsewhere, lists the records to delete at the DNS provider", async () => {
    const deps = await createTestPhaseDeps();

    const { left } = await removeManagedDns(deps, {
      plan: plan("none"),
      domain: DOMAIN,
      provider: "Azure",
      records: RECORDS,
      rootRecord: appRecord(DOMAIN, "20.1.2.3", "x"),
    });

    expect(left).toContain("at your DNS provider");
    expect(left).toContain(`A ${DOMAIN} → 20.1.2.3, instead of the record at ${DOMAIN} above`);
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain("not on Cloudflare");
  });

  it("deletes the www name's record while the domain leads to another server already", async () => {
    const cf = withRecords();
    Object.assign(cf.app, { content: "203.0.113.200" });
    const www = { type: "CNAME" as const, name: `www.${DOMAIN}`, content: TARGET };
    cf.fake.addRecord(cf.zone, { ...www, comment: OPSCREW_MANAGED_COMMENT });
    const { deps } = await depsFor(cf);
    await remove(deps, [...RECORDS, { ...www, purpose: "x" }]);
    expect(remaining(cf).join("\n")).not.toContain("www.");
    expect(deletes(cf)).toHaveLength(1);
  });

  it("keeps the validation records while another deployment's address record sits at the domain", async () => {
    const cf = withRecords();
    cf.fake.addRecord(cf.zone, {
      type: "A",
      name: DOMAIN,
      content: "34.120.0.99",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps, handler } = await depsFor(cf);

    const { deletion, left } = await remove(deps);

    expect(deletion?.records.map((r) => r.id)).toEqual([cf.app.id]);
    expect(handler.requests[0]?.details).not.toContain(VALIDATION);
    expect(remaining(cf)).toContain(`CNAME ${VALIDATION} ${TARGET}`);
    expect(remaining(cf)).toContain(`A ${DOMAIN} 34.120.0.99`);
    expect(left).toContain(`Kept the validation records CNAME ${VALIDATION}`);
    expect(left).toContain(`A ${DOMAIN} → 34.120.0.99`);
    expect(deps.reporter.lines.some((l) => l.message.includes("None of the DNS records"))).toBe(
      false,
    );
  });

  it("keeps them too while a record of the user's own is at the domain", async () => {
    const cf = withRecords();
    cf.zone.records.splice(cf.zone.records.indexOf(cf.app), 1);
    cf.fake.addRecord(cf.zone, { type: "CNAME", name: DOMAIN, content: "elsewhere.example.net" });
    const { deps, handler } = await depsFor(cf);

    const { deletion, left } = await remove(deps);

    expect(deletion).toBeUndefined();
    expect(handler.requests).toEqual([]);
    expect(remaining(cf)).toContain(`CNAME ${VALIDATION} ${TARGET}`);
    expect(left).toContain(`Kept the validation records CNAME ${VALIDATION}`);
    expect(left).toContain(`CNAME ${DOMAIN} → elsewhere.example.net`);
  });

  it("says the validation records are the app's own when the app went back to where it was", async () => {
    const cf = withRecords();
    cf.fake.addRecord(cf.zone, {
      type: "A",
      name: DOMAIN,
      content: "203.0.113.7",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await depsFor(cf);

    const { left } = await removeManagedDns(deps, {
      plan: plan(),
      provider: "AWS",
      domain: DOMAIN,
      records: RECORDS,
      backAt: "the old server",
    });

    expect(remaining(cf)).toContain(`CNAME ${VALIDATION} ${TARGET}`);
    expect(left).toContain("the app on the old server, where the domain leads, doesn't need them");
    expect(left).not.toContain("another deployment");
  });

  it("says only the validation records stay when the domain's record is already gone and another deployment's is there", async () => {
    const cf = withRecords();
    cf.zone.records.splice(
      cf.zone.records.findIndex((record) => record.id === cf.app.id),
      1,
    );
    cf.fake.addRecord(cf.zone, {
      type: "AAAA",
      name: DOMAIN,
      content: "2001:db8::9",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps, handler } = await depsFor(cf);

    const { deletion, left } = await remove(deps);

    expect(deletion).toBeUndefined();
    expect(handler.requests).toEqual([]);
    expect(left).toContain("Kept the validation records");
    expect(deps.reporter.lines.some((l) => l.message.includes("None of the DNS records"))).toBe(
      false,
    );
  });

  it("removes the records of the domain the deployment was provisioned for when the plan names another, and says so", async () => {
    const cf = withRecords();
    const { deps } = await depsFor(cf);

    const { deletion } = await removeManagedDns(deps, {
      plan: plan("cloudflare", `new.${ZONE}`),
      provider: "AWS",
      domain: DOMAIN,
      records: RECORDS,
    });

    expect(deletion?.records).toHaveLength(2);
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain(`provisioned for ${DOMAIN}, not the plan's new.${ZONE}`);
  });

  it("removes them when the plan has no domain any more, through Cloudflare when the token sees the zone", async () => {
    const cf = withRecords();
    const { deps } = await depsFor(cf);

    const { deletion } = await removeManagedDns(deps, {
      plan: plan("none", null),
      provider: "Google Cloud",
      domain: DOMAIN,
      records: RECORDS,
    });

    expect(deletion?.records).toHaveLength(2);
    const warning = deps.reporter.lines.find((line) => line.level === "warn")?.message ?? "";
    expect(warning).toContain("no domain any more");
  });

  it("tells an EC2 public DNS name as an address another customer may be given", async () => {
    const deps = await createTestPhaseDeps();

    const { left } = await remove(deps, [
      appRecord(DOMAIN, "ec2-3-120-0-10.eu-central-1.compute.amazonaws.com", "x"),
    ]);

    expect(left).toContain("another customer");
    expect(left).not.toContain("left dangling");
  });

  it.each([
    "shop-vm.westeurope.cloudapp.azure.com",
    "shop-api.azurewebsites.net",
    "shop-api.blueriver-1a2b3c.westeurope.azurecontainerapps.io",
  ])(
    "tells an Azure name anyone can create again (%s) as one another customer may be given",
    async (target) => {
      const deps = await createTestPhaseDeps();

      const { left } = await removeManagedDns(deps, {
        plan: plan(),
        provider: "Azure",
        domain: DOMAIN,
        records: [appRecord(DOMAIN, target, "x")],
      });

      expect(left).toContain("another customer");
      expect(left).not.toContain("left dangling");
    },
  );

  it("tells a host name no one else can take as left dangling", async () => {
    const deps = await createTestPhaseDeps();

    const { left } = await remove(deps, [
      appRecord(DOMAIN, "opscrew-shop-api-prod-123.eu-central-1.elb.amazonaws.com", "x"),
    ]);

    expect(left).toContain("left dangling");
  });

  it("before the zone is known, lists the root record only as the alternative in a failure's hint", async () => {
    const cf = fakeManagedZone(ZONE);
    const { deps } = await depsFor(cf);
    deps.fetch = async () => {
      throw new Error("network down");
    };

    const error = (await removeManagedDns(deps, {
      plan: plan(),
      provider: "Azure",
      domain: DOMAIN,
      records: [appRecord(DOMAIN, "app.azurecontainerapps.io", "x")],
      rootRecord: appRecord(DOMAIN, "20.1.2.3", "x"),
    }).catch((e: unknown) => e)) as OpsCrewError;

    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.hint).toContain(
      `A ${DOMAIN} → 20.1.2.3, instead of the record at ${DOMAIN} above if ${DOMAIN} is the root of its zone`,
    );
  });

  it("deletes nothing when another deployment's address record appears at the domain while the approval is open", async () => {
    const cf = withRecords();
    const handler = new ScriptedApprovalHandler(() => {
      cf.fake.addRecord(cf.zone, {
        type: "AAAA",
        name: DOMAIN,
        content: "2001:db8::42",
        comment: OPSCREW_MANAGED_COMMENT,
      });
      return true;
    });
    const deps = await createTestPhaseDeps({
      approvalHandler: handler,
      env: { CLOUDFLARE_API_TOKEN: cf.token },
    });
    deps.fetch = cf.fake.fetch;

    const error = (await remove(deps).catch((e: unknown) => e)) as OpsCrewError;

    expect(error).toBeInstanceOf(OpsCrewError);
    expect(error.code).toBe("PLAN_HASH_MISMATCH");
    expect(deletes(cf)).toEqual([]);
    expect(remaining(cf)).toContain(`CNAME ${VALIDATION} ${TARGET}`);
    expect(error.hint).toContain(
      `Keep the validation records if another deployment still serves ${DOMAIN}`,
    );
  });

  it("lists in the kept line only the validation records still in the zone", async () => {
    const cf = withRecords();
    cf.fake.addRecord(cf.zone, {
      type: "A",
      name: DOMAIN,
      content: "34.120.0.99",
      comment: OPSCREW_MANAGED_COMMENT,
    });
    const { deps } = await depsFor(cf);
    const gone = {
      type: "CNAME" as const,
      name: `_gone.${DOMAIN}`,
      content: "_old.acm-validations.aws",
      purpose: "x",
    };

    const { left } = await remove(deps, [...RECORDS, gone]);

    expect(left).toContain(`CNAME ${VALIDATION}`);
    expect(left).not.toContain(`_gone.${DOMAIN}`);
  });

  it("with the plan's domain (no validation records), says which domain it looked at and what to delete under another", async () => {
    const cf = fakeManagedZone(ZONE);
    const { deps } = await depsFor(cf);
    const written = writtenRecords(
      plan(),
      {},
      {
        validation: "acme_validation_records",
        type: "CNAME",
        address: IP,
      },
    );

    expect(
      await removeManagedDns(deps, { plan: plan(), provider: "Google Cloud", ...written }),
    ).toEqual({});

    const info =
      deps.reporter.lines.find((line) => line.message.includes("None of the DNS records"))
        ?.message ?? "";
    expect(info).toContain(`at ${DOMAIN}`);
    expect(info).toContain(`pointing at ${IP}`);
  });
});
