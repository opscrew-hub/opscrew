import { generateKeyPairSync } from "node:crypto";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { MAIL_SETTING_COMMENT, type MailDnsSetting, readReplacedRecords } from "../domain/mail-dns";
import { snapshotWorld } from "../snapshot/__fixtures__/world";
import { type ScriptedApprovalHandler, testPlan } from "../testing";
import { mailPlan } from "../testing/mail-server";
import { mailZone, type StartRecord } from "./__fixtures__/zone";
import { mailDomainOf, parseDkim, setMailRecord } from "./dns";

/** A key pair made for this run, each half as a DKIM record's base64. */
function keys() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return {
    public: publicKey.export({ type: "spki", format: "der" }).toString("base64"),
    private: privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"),
    pkcs1: privateKey.export({ type: "pkcs1", format: "der" }).toString("base64"),
  };
}
const RSA = keys();
const OTHER = keys();
const KEY = RSA.public;
const ED25519 = generateKeyPairSync("ed25519")
  .publicKey.export({ type: "spki", format: "der" })
  .subarray(-32)
  .toString("base64");
const DKIM = { selector: "mail", value: `v=DKIM1; k=rsa; p=${KEY}` };
const DKIM_NAME = "mail._domainkey.example.com";
const DMARC_NAME = "_dmarc.example.com";

/** An app of the user's own that is a mail server at mail.example.com. */
function serverPlan(o: { ports?: number[]; dns?: Record<string, unknown> } = {}): DeployPlan {
  const base = testPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...base,
    app: {
      ...base.app,
      publicPorts: (o.ports ?? [25]).map((port) => ({ port, protocol: "tcp", purpose: "SMTP" })),
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    dns: {
      provider: "cloudflare",
      domain: "mail.example.com",
      zone: "example.com",
      proxied: false,
      ...o.dns,
    },
  });
}

async function set(
  setting: MailDnsSetting,
  o: {
    records?: StartRecord[];
    zone?: ReturnType<typeof mailZone>;
    plan?: DeployPlan;
    answer?: ConstructorParameters<typeof ScriptedApprovalHandler>[0];
    approved?: string[];
  } = {},
) {
  const zone = o.zone ?? mailZone("example.com", o.records);
  const world = await snapshotWorld(o.plan ?? serverPlan(), {
    environment: "prod",
    ...(o.answer === undefined ? {} : { answer: o.answer }),
  });
  const run = () =>
    setMailRecord(world.deps, {
      setting,
      services: { sharedCloudflare: zone.client },
      ...(o.approved === undefined ? {} : { approved: o.approved }),
    });
  return { zone, run, world, requests: world.handler.requests };
}

/** What a TXT record says: Cloudflare keeps a long one in quoted parts. */
const said = (content = "") => content.replaceAll('" "', "").replaceAll('"', "");

const code = (value: string) => expect.objectContaining({ code: value });

describe("opscrew mail dns's run", () => {
  it("writes the DKIM record at the mail domain after one approval, and nothing the second time", async () => {
    const { zone, run, requests } = await set({ dkim: DKIM });
    expect(await run()).toEqual({ domain: "example.com", record: DKIM_NAME, applied: true });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "iac-apply",
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(requests[0]?.confirmPhrase).toBeUndefined();
    expect(zone.all).toHaveLength(1);
    expect(zone.all[0]).toMatchObject({
      type: "TXT",
      name: DKIM_NAME,
      proxied: false,
      comment: MAIL_SETTING_COMMENT,
    });
    expect(said(zone.all[0]?.content)).toBe(DKIM.value);
    const again = await set({ dkim: DKIM }, { zone });
    expect(await again.run()).toMatchObject({ applied: false });
    expect(again.requests).toEqual([]);
    expect(zone.writes).toEqual([`create TXT ${DKIM_NAME}`]);
  });

  it("touches no other record of the domain", async () => {
    const records: StartRecord[] = [
      { type: "MX", name: "example.com", content: "mx.example.net", priority: 1 },
      { type: "TXT", name: "example.com", content: '"v=spf1 -all"' },
    ];
    const { zone, run } = await set({ dmarc: "quarantine" }, { records });
    await run();
    expect(zone.writes).toEqual([`create TXT ${DMARC_NAME}`]);
    expect(zone.all.at(-1)?.content).toBe('"v=DMARC1; p=quarantine"');
  });

  it("replaces a DKIM key OpsCrew didn't write only with the record's name typed", async () => {
    const old = `v=DKIM1; k=rsa; p=${OTHER.public}`;
    const records = [{ type: "TXT", name: DKIM_NAME, content: `"${old}"` }];
    for (const confirmation of ["", "yes", DMARC_NAME]) {
      const { zone, run } = await set(
        { dkim: DKIM },
        { records, answer: () => ({ approved: true, confirmation }) },
      );
      await expect(run()).rejects.toBeInstanceOf(Error);
      expect(zone.writes).toEqual([]);
    }
    const { zone, run, requests, world } = await set({ dkim: DKIM }, { records });
    await run();
    expect(requests[0]).toMatchObject({ allowDestroy: true, confirmPhrase: `DKIM ${DKIM_NAME}` });
    expect(zone.all).toHaveLength(1);
    expect(said(zone.all[0]?.content)).toBe(DKIM.value);
    expect((await readReplacedRecords(world.deps.paths))[0]).toMatchObject({
      name: DKIM_NAME,
      was: [{ content: old }],
    });
  });

  it("replaces a key it set itself after an approval, and another OpsCrew app's only with its name typed", async () => {
    const records = (comment: string) => [
      { type: "TXT", name: DKIM_NAME, content: `"v=DKIM1; k=rsa; p=${OTHER.public}"`, comment },
    ];
    const own = await set({ dkim: DKIM }, { records: records(MAIL_SETTING_COMMENT) });
    await own.run();
    expect(own.requests[0]?.confirmPhrase).toBeUndefined();
    expect(said(own.zone.all[0]?.content)).toBe(DKIM.value);

    // For example the key of a mailcow in the same domain.
    const theirs = records(OPSCREW_MANAGED_COMMENT);
    const untyped = await set(
      { dkim: DKIM },
      { records: theirs, answer: () => ({ approved: true, confirmation: "yes" }) },
    );
    await expect(untyped.run()).rejects.toBeInstanceOf(Error);
    expect(untyped.zone.writes).toEqual([]);
    const typed = await set({ dkim: DKIM }, { records: theirs });
    await typed.run();
    expect(typed.requests[0]).toMatchObject({
      allowDestroy: true,
      confirmPhrase: `DKIM ${DKIM_NAME}`,
      details: expect.stringContaining("another app OpsCrew deployed may still sign with that key"),
    });
    expect(typed.zone.all).toHaveLength(1);
    expect(said(typed.zone.all[0]?.content)).toBe(DKIM.value);
  });

  it("changes only the policy of a DMARC record that is there", async () => {
    const content = '"v=DMARC1; p=none; rua=mailto:reports@example.com; sp=reject"';
    const theirs = await set(
      { dmarc: "reject" },
      { records: [{ type: "TXT", name: DMARC_NAME, content }] },
    );
    await theirs.run();
    expect(theirs.requests[0]).toMatchObject({ confirmPhrase: `DMARC ${DMARC_NAME}` });
    expect(theirs.zone.writes).toEqual(["update r1"]);
    expect(theirs.zone.all[0]?.comment).toBeUndefined();
    expect(theirs.zone.all[0]?.content).toBe(
      '"v=DMARC1; p=reject; rua=mailto:reports@example.com; sp=reject"',
    );
    // OpsCrew's own needs an approval, but no typed name.
    const own = await set(
      { dmarc: "none" },
      {
        records: [
          {
            type: "TXT",
            name: DMARC_NAME,
            content: '"v=DMARC1; p=quarantine"',
            comment: OPSCREW_MANAGED_COMMENT,
          },
        ],
      },
    );
    await own.run();
    expect(own.requests[0]?.confirmPhrase).toBeUndefined();
    expect(own.zone.all[0]).toMatchObject({
      content: '"v=DMARC1; p=none"',
      comment: MAIL_SETTING_COMMENT,
    });
    const same = await set({ dmarc: "none" }, { zone: own.zone });
    expect(await same.run()).toMatchObject({ applied: false });
  });

  it("changes neither of two DMARC records", async () => {
    const record = { type: "TXT", name: DMARC_NAME, content: '"v=DMARC1; p=none"' };
    const { zone, run, requests } = await set({ dmarc: "reject" }, { records: [record, record] });
    await expect(run()).rejects.toEqual(code("PHASE_PRECONDITION"));
    expect(requests).toEqual([]);
    expect(zone.writes).toEqual([]);
  });

  it("refuses a hash of another plan, and writes nothing when the record changed after it was shown", async () => {
    const shown = await set({ dkim: DKIM }, { answer: () => false });
    await expect(shown.run()).rejects.toEqual(code("APPROVAL_REFUSED"));
    const hash = shown.requests[0]?.planHash ?? "";
    // What is there changed since --plan-only; or another value is asked for.
    const records = [{ type: "TXT", name: DKIM_NAME, content: '"v=DKIM1; p=other"' }];
    for (const other of [
      await set({ dkim: DKIM }, { records, approved: [hash] }),
      await set({ dkim: { ...DKIM, value: `v=DKIM1; p=${OTHER.public}` } }, { approved: [hash] }),
      await set({ dmarc: "none" }, { approved: [hash] }),
    ]) {
      await expect(other.run()).rejects.toEqual(code("PLAN_HASH_MISMATCH"));
      expect(other.requests).toEqual([]);
      expect(other.zone.writes).toEqual([]);
    }
    const late = await set(
      { dkim: DKIM },
      {
        approved: [hash],
        answer: () => {
          late.zone.all.push({ id: "x", ttl: 1, ...records[0] } as never);
          return true;
        },
      },
    );
    await expect(late.run()).rejects.toEqual(code("PLAN_HASH_MISMATCH"));
    expect(late.zone.writes).toEqual([]);
    const right = await set({ dkim: DKIM }, { approved: [hash] });
    expect(await right.run()).toMatchObject({ applied: true });
  });

  it("refuses mailcow, an app without mail ports and one without a domain", async () => {
    for (const plan of [
      mailPlan({ cloud: true }),
      serverPlan({ ports: [8000] }),
      serverPlan({ dns: { provider: "none", domain: undefined, zone: undefined } }),
    ]) {
      const { zone, run, requests } = await set({ dmarc: "none" }, { plan });
      await expect(run()).rejects.toEqual(code("PHASE_PRECONDITION"));
      expect(requests).toEqual([]);
      expect(zone.writes).toEqual([]);
    }
  });

  it("refuses during a move of the zone or of the app", async () => {
    const zoneMove = {
      ...serverPlan(),
      cloudflareMove: {
        zone: "example.com",
        from: { accountId: "a".repeat(32), zoneId: "b".repeat(32) },
        to: { accountId: "c".repeat(32) },
        startedAt: "2026-11-20T10:00:00.000Z",
        dsAtStart: false,
        step: "started",
      },
    } as DeployPlan;
    const appMove = DeployPlanSchema.parse({
      ...serverPlan(),
      retarget: {
        from: { target: serverPlan().target },
        step: "renamed",
        startedAt: "2026-11-20T10:00:00.000Z",
      },
    });
    for (const [plan, message] of [
      [zoneMove, /to another Cloudflare account is in progress/],
      [appMove, /^A move to .+ is in progress\./],
    ] as const) {
      const { zone, run, requests } = await set({ dkim: DKIM }, { plan });
      await expect(run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        message: expect.stringMatching(message),
      });
      expect(requests).toEqual([]);
      expect(zone.writes).toEqual([]);
    }
  });

  it("refuses a zone that moved away, and says when a record in one counts only later", async () => {
    const moved = await set({ dkim: DKIM }, { zone: mailZone("example.com", [], "moved") });
    await expect(moved.run()).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringContaining("moved to another Cloudflare account"),
    });
    expect(moved.zone.writes).toEqual([]);
    const pending = await set({ dkim: DKIM }, { zone: mailZone("example.com", [], "pending") });
    expect(await pending.run()).toMatchObject({ applied: true });
    expect(pending.world.deps.reporter.text()).toContain(
      "counts only once the domain's nameservers point to Cloudflare",
    );
    const active = await set({ dkim: DKIM });
    await active.run();
    expect(active.world.deps.reporter.text()).not.toContain("nameservers");
  });

  it("says how to go on where the name is an alias", async () => {
    for (const [setting, name] of [
      [{ dkim: DKIM }, DKIM_NAME],
      [{ dmarc: "none" }, DMARC_NAME],
    ] as [MailDnsSetting, string][]) {
      const { run } = await set(setting, {
        records: [{ type: "CNAME", name, content: "mail.example.net" }],
      });
      const error = await run().then(
        () => undefined,
        (e: Error) => e,
      );
      expect(error?.message).toContain("where the alias leads, or delete the alias");
      expect(error?.message).not.toContain("AAAA");
    }
  });

  it("gives the record to add by hand where the DNS isn't in reach", async () => {
    const plan = serverPlan({ dns: { provider: "none" } });
    const other = mailZone("example.org");
    for (const o of [{ plan }, { zone: other }]) {
      const { run, requests } = await set({ dkim: DKIM }, o);
      await expect(run()).rejects.toMatchObject({
        code: "PHASE_PRECONDITION",
        hint: expect.stringContaining(DKIM.value),
      });
      expect(requests).toEqual([]);
    }
    expect(other.writes).toEqual([]);
  });
});

describe("mailDomainOf", () => {
  it.each([
    ["mail.example.com", "example.com", "example.com"],
    ["example.com", "example.com", "example.com"],
    ["mail.eu.example.com", "example.com", "eu.example.com"],
    ["mail.example.co.uk", "example.co.uk", "example.co.uk"],
  ])("takes %s in %s as the mail server of %s", (host, zone, domain) => {
    expect(mailDomainOf(host, zone)).toBe(domain);
  });
});

describe("parseDkim", () => {
  it("reads the selector and the whole record", () => {
    expect(parseDkim(`Mail=${DKIM.value}`)).toEqual(DKIM);
    expect(parseDkim(`2026a=v=DKIM1;k=ed25519;p=${ED25519}`)).toEqual({
      selector: "2026a",
      value: `v=DKIM1; k=ed25519; p=${ED25519}`,
    });
  });

  it("takes tags in any order after v, and the quoted parts mail servers print", () => {
    expect(parseDkim(`mail=v=DKIM1; p=${KEY}; t=s; n=main key;`).value).toBe(
      `v=DKIM1; p=${KEY}; t=s; n=main key`,
    );
    const parts = `"v=DKIM1; k=rsa; " "p=${KEY.slice(0, 200)}"\n\t"${KEY.slice(200)}"`;
    expect(parseDkim(`mail=${parts}`)).toEqual(DKIM);
  });

  it.each([
    ["a PKCS#8 private key", `v=DKIM1; k=rsa; p=${RSA.private}`],
    ["a PKCS#1 private key", `v=DKIM1; k=rsa; p=${RSA.pkcs1}`],
    ["a cut-off public key", `v=DKIM1; k=rsa; p=${KEY.slice(0, 200)}`],
    [
      "something after the key",
      `v=DKIM1; p=${Buffer.concat([Buffer.from(KEY, "base64"), Buffer.from("x")]).toString("base64")}`,
    ],
    ["an RSA key as Ed25519", `v=DKIM1; k=ed25519; p=${KEY}`],
    ["an Ed25519 key as RSA", `v=DKIM1; p=${ED25519}`],
    ["another kind of key", `v=DKIM1; k=dsa; p=${KEY}`],
    ["two keys", `v=DKIM1; p=${KEY}; p=${OTHER.public}`],
    ["v that isn't first", `k=rsa; v=DKIM1; p=${KEY}`],
    ["an open quote", `"v=DKIM1; p=${KEY}`],
    ["no text between two tags", `v=DKIM1;; p=${KEY}`],
  ])("refuses %s without repeating it", (_what, value) => {
    let error: unknown;
    try {
      parseDkim(`mail=${value}`);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    const { message, hint } = error as Error & { hint: string };
    const key = /p=([^;"]*)/.exec(value)?.[1] ?? "";
    expect(`${message}${hint}`).not.toContain(key.slice(0, 20));
  });

  it.each([
    DKIM.value,
    `=${DKIM.value}`,
    `mail.=${DKIM.value}`,
    `a b=${DKIM.value}`,
    "mail=v=DKIM1; p=",
    `mail=${KEY}`,
    `mail=v=DKIM1; p=${KEY}\n-----BEGIN`,
    `mail=v=DKIM1; p=${KEY}" "x`,
  ])("refuses a selector or a value of another form (%#)", (text) => {
    try {
      parseDkim(text);
      expect.unreachable();
    } catch (error) {
      expect(error).toMatchObject({ code: "INVALID_INPUT" });
      expect((error as Error).message).not.toContain(KEY);
    }
  });
});
