import { readFile } from "node:fs/promises";
import type { CloudflareDnsRecord, CloudflareZoneRecordInput } from "@opscrew/connector-cloudflare";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import type { ApprovalRequest } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import {
  mailDnsPlanFile,
  mailDnsRecords,
  mailRecordWords,
  planMailDns,
  readReplacedRecords,
  syncMailDns,
} from "./mail-dns";

const MAIL = { hostname: "mail.example.com", domain: "example.com" };
const ADDRESS = { ipv4: "203.0.113.10", ipv6: "2001:db8::10" };
const DKIM = { selector: "dkim", value: "v=DKIM1;k=rsa;t=s;s=email;p=MIIB/abc+def" };

/** A zone in memory, with what was written to it. */
function zone(records: Omit<CloudflareDnsRecord, "id" | "ttl">[] = []) {
  let next = 1;
  const all: CloudflareDnsRecord[] = records.map((r) => ({ id: `r${next++}`, ttl: 1, ...r }));
  const calls: string[] = [];
  return {
    all,
    calls,
    async listDnsRecords(_zone: string, filter: { name?: string } = {}) {
      return all.filter((r) => filter.name === undefined || r.name === filter.name);
    },
    async createZoneRecords(_zone: string, posts: readonly CloudflareZoneRecordInput[]) {
      return posts.map((post) => {
        const id = `r${next++}`;
        calls.push(`create ${post.type} ${post.name}`);
        all.push({ content: "", ...post, id } as CloudflareDnsRecord);
        return id;
      });
    },
    async updateRecord(_zone: string, id: string, fields: Partial<CloudflareDnsRecord>) {
      calls.push(`update ${id}`);
      const found = all.find((r) => r.id === id);
      if (found === undefined) throw new Error(`no record ${id}`);
      Object.assign(found, fields);
      return { ...found, proxied: false } as never;
    },
    async deleteRecord(_zone: string, id: string) {
      calls.push(`delete ${id}`);
      all.splice(
        all.findIndex((r) => r.id === id),
        1,
      );
    },
  };
}

/** Approves every request except those whose title holds one of `refuse`. */
const approver = (refuse: string[] = []) => {
  const asked: ApprovalRequest[] = [];
  return {
    asked,
    handler: {
      async request(request: ApprovalRequest) {
        asked.push(request);
        return refuse.some((text) => request.title.includes(text))
          ? { approved: false, approver: "tester", reason: "no" }
          : { approved: true, approver: "tester", confirmation: request.confirmPhrase };
      },
    },
  };
};

async function sync(
  client: ReturnType<typeof zone>,
  refuse: string[] = [],
  planOnly = false,
  root?: string,
  address: { ipv4: string; ipv6?: string } | undefined = ADDRESS,
) {
  const { asked, handler } = approver(refuse);
  const deps = await createTestPhaseDeps({
    approvalHandler: handler as never,
    ...(root === undefined ? {} : { root }),
  });
  const outcome = await syncMailDns(deps, {
    client,
    app: "post",
    mail: MAIL,
    zoneId: "z1",
    zoneName: "example.com",
    address,
    dkim: DKIM,
    command: "opscrew provision",
    phase: "provision",
    planOnly,
  });
  return { deps, asked, outcome };
}

describe("a mail server's DNS records (FR-10308)", () => {
  it("writes every record after one approval bound to the plan's hash, never proxied", async () => {
    const client = zone();
    const { asked, outcome, deps } = await sync(client);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "iac-apply", planHash: outcome.planHash });
    expect(asked[0]?.allowDestroy).toBeUndefined();
    expect(outcome.applied).toBe(true);
    expect(client.all.map((r) => [r.type, r.name, r.content, r.priority])).toEqual([
      ["MX", "example.com", "mail.example.com", 10],
      ["CNAME", "autodiscover.example.com", "mail.example.com", undefined],
      ["CNAME", "autoconfig.example.com", "mail.example.com", undefined],
      ["TXT", "example.com", '"v=spf1 mx -all"', undefined],
      ["TXT", "_dmarc.example.com", '"v=DMARC1; p=quarantine"', undefined],
      ["TXT", "dkim._domainkey.example.com", `"${DKIM.value}"`, undefined],
    ]);
    for (const record of client.all) {
      expect(record).toMatchObject({ proxied: false, comment: OPSCREW_MANAGED_COMMENT });
    }
    // A second run asks and writes nothing.
    client.calls.length = 0;
    const again = await sync(client);
    expect(again.asked).toEqual([]);
    expect(client.calls).toEqual([]);
    expect(again.outcome.applied).toBe(false);
    expect(deps.audit.entries.some((e) => e.action === "mail dns records written")).toBe(true);
  });

  it("replaces someone else's MX only by its typed name, showing both", async () => {
    const client = zone([
      { type: "MX", name: "example.com", content: "mx1.example.net", priority: 1 },
      { type: "MX", name: "example.com", content: "mx2.example.net", priority: 5 },
    ]);
    const { asked } = await sync(client);
    expect(asked).toHaveLength(2);
    expect(asked[0]?.details).not.toContain("mx1.example.net");
    expect(asked[1]).toMatchObject({
      allowDestroy: true,
      confirmPhrase: "MX example.com",
    });
    expect(asked[1]?.details).toContain(
      "MX example.com → mail.example.com (priority 10), instead of mx1.example.net (priority 1), mx2.example.net (priority 5)",
    );
    expect(client.all.filter((r) => r.type === "MX").map((r) => r.content)).toEqual([
      "mail.example.com",
    ]);
    // The new one is there before the old ones go.
    expect(client.calls.indexOf("create MX example.com")).toBeLessThan(
      client.calls.indexOf("delete r1"),
    );
  });

  it("leaves a record whose replacement is refused, and goes on", async () => {
    const client = zone([
      { type: "MX", name: "example.com", content: "mx1.example.net", priority: 1 },
      { type: "TXT", name: "example.com", content: '"v=spf1 include:example.net ~all"' },
    ]);
    const { outcome, deps } = await sync(client, ["MX example.com"]);
    expect(outcome.left).toEqual([
      { record: "MX example.com", hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    expect(client.all.find((r) => r.type === "MX")?.content).toBe("mx1.example.net");
    expect(client.all.find((r) => r.id === "r2")?.content).toBe(
      '"v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 include:example.net ~all"',
    );
    expect(deps.reporter.text()).toContain("mail for the domain keeps going there");
  });

  it("writes nothing when the plan for the new records is refused", async () => {
    const client = zone();
    await expect(sync(client, ["Write the mail DNS records"])).rejects.toMatchObject({
      code: "APPROVAL_REFUSED",
    });
    expect(client.calls).toEqual([]);
  });

  it("keeps a DMARC record, and an SPF record that names the domain's MX host", async () => {
    const client = zone([
      { type: "TXT", name: "example.com", content: '"v=spf1 a mx ~all"' },
      { type: "TXT", name: "example.com", content: '"google-site-verification=abc"' },
      { type: "TXT", name: "_dmarc.example.com", content: '"v=DMARC1; p=reject"' },
    ]);
    const plans = await planMailDns(client, {
      app: "post",
      zoneId: "z1",
      zoneName: "example.com",
      mail: MAIL,
      address: ADDRESS,
      replaced: [],
      records: mailDnsRecords(MAIL, DKIM),
    });
    expect(plans.existing).toEqual([]);
    expect(plans.main?.changes.map((c) => c.role)).toEqual([
      "MX",
      "autodiscover",
      "autoconfig",
      "DKIM",
    ]);
    expect(plans.notes.join()).toContain("_dmarc.example.com stays as it is: v=DMARC1; p=reject");
  });

  it("writes MX and SPF beside an alias at the zone's apex, which Cloudflare flattens", async () => {
    const client = zone([{ type: "CNAME", name: "example.com", content: "site.example.net" }]);
    const { deps } = await sync(client);
    expect(client.calls).toContain("create MX example.com");
    expect(client.calls).toContain("create TXT example.com");
    expect(client.all.find((r) => r.name === "example.com")?.content).toBe("site.example.net");
    expect(deps.reporter.text()).not.toContain("is an alias");
  });

  it("writes neither beside an alias below the apex, and says how to keep what runs there", async () => {
    const mail = { hostname: "mail.post.example.com", domain: "post.example.com" };
    const client = zone([{ type: "CNAME", name: "post.example.com", content: "site.example.net" }]);
    const plans = await planMailDns(client, {
      app: "post",
      zoneId: "z1",
      zoneName: "example.com",
      mail,
      address: ADDRESS,
      replaced: [],
      records: mailDnsRecords(mail, DKIM),
    });
    expect(plans.main?.changes.map((c) => c.role)).not.toContain("MX");
    expect(plans.main?.changes.map((c) => c.role)).not.toContain("SPF");
    expect(plans.notes.join()).toContain("To keep what runs there, put A and AAAA records");
    expect(plans.notes.join()).not.toContain("remove the alias");
  });

  const EXISTING = {
    type: "TXT",
    name: "example.com",
    content: '"v=spf1 include:example.net ~all"',
  };
  const spfAt = (client: ReturnType<typeof zone>) => client.all.find((r) => r.id === "r1")?.content;

  it("puts the server's new address in place of the one it added, and keeps the user's text", async () => {
    const client = zone([EXISTING]);
    const { deps } = await sync(client);
    expect(spfAt(client)).toBe(
      '"v=spf1 ip4:203.0.113.10 ip6:2001:db8::10 include:example.net ~all"',
    );
    const again = await sync(client, [], false, deps.paths.root);
    expect(again.asked).toEqual([]);
    const moved = await sync(client, [], false, deps.paths.root, { ipv4: "198.51.100.7" });
    expect(moved.asked.map((request) => request.confirmPhrase)).toEqual(["SPF example.com"]);
    expect(spfAt(client)).toBe('"v=spf1 ip4:198.51.100.7 include:example.net ~all"');
    const kept = (await readReplacedRecords(deps.paths)).filter(({ role }) => role === "SPF");
    expect(kept.map(({ was }) => was[0]?.content)).toEqual(["v=spf1 include:example.net ~all"]);
  });

  it("names the server by its host name while its address isn't known", async () => {
    const client = zone([EXISTING]);
    const plans = await planMailDns(client, {
      app: "post",
      zoneId: "z1",
      zoneName: "example.com",
      mail: MAIL,
      address: undefined,
      replaced: [],
      records: mailDnsRecords(MAIL, DKIM),
    });
    expect(plans.existing[0]?.changes[0]?.wanted.content).toBe(
      "v=spf1 a:mail.example.com include:example.net ~all",
    );
  });

  it("says that an SPF record with mx doesn't cover the server while the mail goes elsewhere", async () => {
    const client = zone([
      { type: "MX", name: "example.com", content: "mx.example.net", priority: 5 },
      { type: "TXT", name: "example.com", content: '"v=spf1 mx ~all"' },
    ]);
    const { deps } = await sync(client, ["MX example.com"]);
    expect(deps.reporter.text()).toContain(
      "add `ip4:203.0.113.10` and `ip6:2001:db8::10` to the record",
    );
  });

  it("changes neither of two SPF records, and says why", async () => {
    const client = zone([
      { type: "TXT", name: "example.com", content: '"v=spf1 include:a.example.net ~all"' },
      { type: "TXT", name: "example.com", content: '"v=spf1 include:b.example.net ~all"' },
    ]);
    const { deps } = await sync(client);
    expect(client.calls.some((c) => c.startsWith("update"))).toBe(false);
    expect(deps.reporter.text()).toContain("has 2 SPF records");
  });

  it("writes none when a record changed after the plan was shown", async () => {
    const client = zone();
    const handler = {
      async request() {
        client.all.push({
          id: "x",
          type: "MX",
          name: "example.com",
          content: "new.example.net",
          ttl: 1,
        });
        return { approved: true, approver: "tester" };
      },
    };
    const deps = await createTestPhaseDeps({ approvalHandler: handler as never });
    await expect(
      syncMailDns(deps, {
        client,
        app: "post",
        mail: MAIL,
        zoneId: "z1",
        zoneName: "example.com",
        address: ADDRESS,
        dkim: DKIM,
        command: "opscrew provision",
        phase: "provision",
        planOnly: false,
      }),
    ).rejects.toMatchObject({ code: "PLAN_HASH_MISMATCH" });
    expect(client.calls).toEqual([]);
  });

  const dmarcOf = (client: ReturnType<typeof zone>) =>
    client.all.find((r) => r.name === "_dmarc.example.com")?.content;

  it.each([
    ["an MX", { type: "MX", name: "example.com", content: "mx.example.net", priority: 5 }],
    ["an SPF record", { type: "TXT", name: "example.com", content: '"v=spf1 a mx ~all"' }],
  ])("only watches with DMARC when the domain already had %s", async (_name, record) => {
    const client = zone([record]);
    const { asked } = await sync(client);
    expect(dmarcOf(client)).toBe('"v=DMARC1; p=none"');
    expect(asked[0]?.details).toContain("says p=none, because example.com already had");
    expect(asked[0]?.details).toContain("change p=none to p=quarantine");
  });

  const spfOf = (client: ReturnType<typeof zone>) =>
    client.all.find((r) => r.type === "TXT" && r.content.includes("v=spf1"))?.content;

  it("doesn't refuse what may send already when it adds the first SPF record", async () => {
    const client = zone([
      { type: "MX", name: "example.com", content: "mx.example.net", priority: 5 },
    ]);
    const { asked, deps } = await sync(client, ["MX example.com"]);
    expect(spfOf(client)).toBe('"v=spf1 mx ~all"');
    expect(asked[0]?.details).toContain("ends in ~all, because something else may send");
    // The next run changes nothing of it, nor does one after the old MX is gone.
    await sync(client, ["MX example.com"], false, deps.paths.root);
    expect(spfOf(client)).toBe('"v=spf1 mx ~all"');
    client.all.splice(0, client.all.length, ...client.all.filter((r) => r.type !== "MX"));
    const again = await sync(client, [], false, deps.paths.root);
    expect(again.asked).toHaveLength(1);
    expect(spfOf(client)).toBe('"v=spf1 mx ~all"');
  });

  it.each(["-all", "~all"])(
    "asks for quarantine when nothing else sent for the domain, whose SPF is OpsCrew's with %s",
    async (end) => {
      // What the mail server itself needs, set by hand before, is no other sender.
      const client = zone([
        { type: "MX", name: "example.com", content: "mail.example.com", priority: 10 },
        { type: "TXT", name: "example.com", content: `"v=spf1 mx ${end}"` },
        { type: "TXT", name: "example.com", content: '"site=1"' },
      ]);
      const { asked } = await sync(client);
      expect(dmarcOf(client)).toBe('"v=DMARC1; p=quarantine"');
      expect(asked[0]?.details).toContain("change it to p=reject");
    },
  );

  it("keeps what it replaced on this computer, and still only watches after that", async () => {
    const client = zone([
      { type: "MX", name: "example.com", content: "mx.example.net", priority: 5 },
      { type: "TXT", name: "example.com", content: '"v=spf1 include:example.net ~all"' },
    ]);
    const { deps, asked } = await sync(client, ["SPF example.com"]);
    expect(asked[1]?.details).toContain("keeps the old value on this computer");
    for (const { confirmPhrase, details } of asked) {
      // Of an SPF record destroy names what OpsCrew added, never its earlier text.
      if (confirmPhrase?.startsWith("SPF")) expect(details).not.toContain("shows it again");
    }
    // Only what was replaced: the refused SPF record is as it was.
    expect(await readReplacedRecords(deps.paths)).toMatchObject([
      {
        role: "MX",
        name: "example.com",
        was: [{ type: "MX", content: "mx.example.net", priority: 5 }],
        now: "MX example.com → mail.example.com (priority 10)",
      },
    ]);
    // The user deletes the DMARC record and the old SPF: another run still knows of the old MX.
    client.all.splice(0, client.all.length, ...client.all.filter((r) => r.type === "MX"));
    await sync(client, [], false, deps.paths.root);
    expect(dmarcOf(client)).toBe('"v=DMARC1; p=none"');
  });

  it("knows the words a script confirms a record with", () => {
    expect([...mailRecordWords(MAIL)]).toEqual(expect.arrayContaining(["MX", "SPF", MAIL.domain]));
    expect(mailRecordWords(MAIL).has("example.net")).toBe(false);
  });

  it("only shows and keeps the plans with planOnly", async () => {
    const client = zone();
    const { asked, outcome, deps } = await sync(client, [], true);
    expect(asked).toEqual([]);
    expect(client.calls).toEqual([]);
    expect(outcome).toMatchObject({ applied: false, approvals: [] });
    const kept = JSON.parse(
      await readFile(mailDnsPlanFile(deps.paths, outcome.planHash ?? ""), "utf8"),
    );
    expect(kept.planHash).toBe(outcome.planHash);
  });
});
