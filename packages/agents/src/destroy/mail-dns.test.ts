import { stat } from "node:fs/promises";
import { OPSCREW_MANAGED_COMMENT } from "@opscrew/connector-cloudflare";
import { HostFactsSchema, MAILCOW_DIR, MAILCOW_PROJECT } from "@opscrew/connector-ssh-host";
import { findExecutable, OpsCrewError } from "@opscrew/core";
import { readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAIL,
  type MailProject,
  mailProject,
  turnOnOffsite,
} from "../provision/__fixtures__/mail-server";
import { mailcowSecretsFile } from "../provision/mailcow-secrets";
import { runProvision } from "../provision/run";
import { ED25519_FINGERPRINT, OWN_IPV4 } from "../testing";
import { runDestroy } from "./run";
import type { DestroyOptions, DestroyPreview } from "./types";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

/** A mail server set up on the user's own server, with a record of theirs in the zone. */
async function deployed(answer?: Parameters<typeof mailProject>[0]) {
  const s = await mailProject({
    records: [{ type: "TXT", name: "example.com", content: '"site=1"' }],
    ...answer,
  });
  await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });
  s.engine.changes = [];
  s.handler.requests.length = 0;
  return s;
}

const destroy = (s: MailProject, options: DestroyOptions = {}) =>
  runDestroy(s.deps, {
    services: {
      engine: s.services.engine,
      // A mail server has nothing on GitHub: asking for it would fail here.
      github: null,
      cloudflare: { verifyToken: async () => ({ ok: true, message: "ok" }) },
      ...(s.services.sharedCloudflare === undefined
        ? {}
        : { sharedCloudflare: s.services.sharedCloudflare }),
      ...(s.services.own === undefined ? {} : { own: s.services.own }),
    },
    confirm: async () => true,
    ...options,
  });

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

describe.skipIf(!findExecutable("git"))("destroy of a mail server (FR-10314)", () => {
  it("lists and removes its DNS records first, and keeps the mail and its passwords", async () => {
    const s = await deployed();
    await destroy(s);
    expect(s.zone.all.map((r) => r.content)).toEqual(['"site=1"']);
    const [dns] = s.handler.requests;
    expect(dns).toMatchObject({ allowDestroy: true, confirmPhrase: "post" });
    expect(dns?.details).toContain("MX example.com → mail.example.com");
    const teardown = s.host.applies.at(-1)?.plan;
    expect(teardown?.steps.find((step) => step.id === "mailcow-install")?.params).toMatchObject({
      remove: true,
    });
    expect(
      teardown?.steps.find((step) => step.id === "mailcow-install")?.params.purgeData,
    ).not.toBe(true);
    expect(await exists(mailcowSecretsFile(s.deps.paths))).toBe(true);
  });

  it("stops before anything changes when the plan names another mail server, whose records it would look for (#607)", async () => {
    const s = await deployed();
    const records = structuredClone(s.zone.all);
    const file = s.deps.paths.files.plan;
    const plan = await readArtifact("plan", file);
    const hostname = "post.example.com";
    const mail = { ...MAIL, hostname };
    await writeArtifact("plan", file, {
      ...plan,
      ...{ dns: { ...plan.dns, domain: hostname }, mailServer: mail },
    });
    const applies = s.host.applies.length;
    await expect(destroy(s)).rejects.toMatchObject({
      message: expect.stringContaining(
        "deployed as mail.example.com, and the plan names post.example.com",
      ),
      hint: expect.stringContaining("run `opscrew destroy` again"),
    });
    expect(s.zone.all).toEqual(records);
    expect(s.handler.requests).toEqual([]);
    expect(s.host.applies).toHaveLength(applies);
    // With the names put back, its records are listed and go with their own approval.
    await writeArtifact("plan", file, plan);
    await destroy(s);
    expect(s.zone.all.map((r) => r.content)).toEqual(['"site=1"']);
  });

  it("deletes the mail only when asked, and then its passwords too", async () => {
    const s = await deployed();
    await destroy(s, { deleteData: true });
    const step = s.host.applies.at(-1)?.plan.steps.find(({ id }) => id === "mailcow-install");
    expect(step?.params).toMatchObject({ remove: true, purgeData: true });
    expect(await exists(mailcowSecretsFile(s.deps.paths))).toBe(false);
  });

  it("leaves an SPF record the user extended, and says so", async () => {
    const s = await deployed();
    const spf = s.zone.all.find((r) => r.content.includes("v=spf1"));
    if (spf === undefined) throw new Error("no SPF record");
    spf.content = '"v=spf1 mx include:example.net -all"';
    const { remaining } = await destroy(s);
    expect(s.zone.all.map((r) => r.content)).toEqual([
      '"site=1"',
      '"v=spf1 mx include:example.net -all"',
    ]);
    expect(s.handler.requests[0]?.details).not.toContain("v=spf1");
    expect(remaining.join("\n")).toContain(
      "v=spf1 mx include:example.net -all, which was changed since OpsCrew wrote it: take `mx` out of it",
    );
  });

  it("names only its own parts of an SPF record that got other senders since", async () => {
    const s = await deployed({
      records: [{ type: "TXT", name: "example.com", content: '"v=spf1 include:example.net ~all"' }],
    });
    const spf = s.zone.all.find((r) => r.content.includes("v=spf1"));
    if (spf === undefined) throw new Error("no SPF record");
    spf.content = `"v=spf1 ip4:${OWN_IPV4} include:example.net include:later.example ~all"`;
    const { remaining } = await destroy(s);
    const left = remaining.join("\n");
    expect(left).toContain(`take \`ip4:${OWN_IPV4}\` out of it`);
    expect(left).toContain("leave the rest");
    expect(left).not.toContain("`v=spf1");
  });

  it("leaves another TXT record of the domain that OpsCrew wrote", async () => {
    const s = await deployed({
      records: [
        {
          type: "TXT",
          name: "example.com",
          content: '"site=1"',
          comment: OPSCREW_MANAGED_COMMENT,
        },
      ],
    });
    await destroy(s);
    expect(s.zone.all.map((r) => r.content)).toEqual(['"site=1"']);
  });

  it("shows the records it replaced, and how to put them back, without doing it", async () => {
    const s = await deployed({
      records: [
        { type: "MX", name: "example.com", content: "mx.example.net", priority: 5 },
        { type: "TXT", name: "example.com", content: '"v=spf1 include:example.net ~all"' },
      ],
    });
    const { remaining } = await destroy(s);
    const [dns] = s.handler.requests;
    for (const text of [dns?.details, remaining.join("\n")]) {
      expect(text).toContain("MX example.com → mx.example.net (priority 5)");
      expect(text).toContain(`take \`ip4:${OWN_IPV4}\` out of it`);
      expect(text).not.toContain("`v=spf1 include:example.net ~all`");
      expect(text).toContain("doesn't put");
    }
    expect(s.zone.all.map((r) => [r.type, r.content])).toEqual([
      ["TXT", `"v=spf1 ip4:${OWN_IPV4} include:example.net ~all"`],
    ]);
  });

  describe("with copies off the server", () => {
    const LEFT =
      "Any off-server copies of the snapshots in your bucket post-backups at https://s3.eu-central-1.wasabisys.com (eu-central-1): OpsCrew never deletes them";
    const COPIES =
      "The off-server copies of the snapshots stay in your bucket post-backups at https://s3.eu-central-1.wasabisys.com (eu-central-1): OpsCrew never deletes them";

    /** One with mail and snapshots on the server, and copies in the user's bucket. */
    async function withCopies() {
      const s = await deployed();
      await turnOnOffsite(s);
      s.host.facts = HostFactsSchema.parse({
        ...s.host.facts,
        volumeProjects: [MAILCOW_PROJECT],
        snapshotDirs: ["post"],
      });
      const previews: DestroyPreview[] = [];
      const run = (options: DestroyOptions = {}) =>
        destroy(s, {
          ...options,
          confirm: async (preview) => {
            previews.push(preview);
            return true;
          },
        });
      /** Nothing went to the bucket. */
      const bucketUntouched = () =>
        expect(
          s.runner.calls.filter(({ command }) => command === "docker" || command === "rclone"),
        ).toEqual([]);
      return { s, previews, run, bucketUntouched };
    }

    it("keeps the mail and the snapshots, and says where they are and how to remove them", async () => {
      const { s, previews, run, bucketUntouched } = await withCopies();
      const { remaining } = await run();
      expect(previews[0]?.dataWarning).toBeUndefined();
      const said = s.deps.reporter.text();
      expect(said).toContain("its snapshots in /srv/apps/post/.snapshots");
      expect(said).toContain(`all the mail with mailcow's settings in ${MAILCOW_DIR}) is kept.`);
      const left = remaining.join("\n");
      expect(left).toContain(`the folder ${MAILCOW_DIR} and the Docker volumes`);
      expect(left).toContain("the app's snapshots in /srv/apps/post/.snapshots");
      expect(left).toContain(`\`rm -rf ${MAILCOW_DIR}\``);
      expect(left).toContain(LEFT);
      expect(s.host.facts.snapshotDirs).toEqual(["post"]);
      bucketUntouched();
    });

    it("deletes the mail with the snapshots on the server when asked, and never the copies", async () => {
      const { s, previews, run, bucketUntouched } = await withCopies();
      const { remaining } = await run({ deleteData: true });
      const teardown = s.handler.requests.find((r) => r.kind === "host-apply");
      expect(teardown).toMatchObject({ allowDestroy: true, confirmPhrase: "post" });
      for (const text of [previews[0]?.dataWarning, teardown?.details]) {
        expect(text).toContain("all the mail, mailboxes and settings of the mail server");
        expect(text).toContain("its snapshots in /srv/apps/post/.snapshots");
        expect(text).toContain(COPIES);
      }
      expect(s.host.facts.snapshotDirs).toEqual([]);
      expect(remaining.join("\n")).not.toContain(MAILCOW_DIR);
      expect(remaining.join("\n")).toContain(LEFT);
      expect(await exists(mailcowSecretsFile(s.deps.paths))).toBe(false);
      bucketUntouched();
    });
  });

  it("says that the DNS records are gone when a later approval is refused, and who writes them", async () => {
    let refuse = false;
    const s = await deployed({ answer: (r) => !(refuse && r.kind === "host-apply") });
    refuse = true;
    const error = await destroy(s).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringContaining("DNS records are deleted already"),
      hint: expect.stringContaining("run `opscrew provision`, which writes them again"),
    });
    expect(s.zone.all.map((r) => r.content)).toEqual(['"site=1"']);
    refuse = false;
    await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });
    expect(s.zone.all.some((r) => r.type === "MX")).toBe(true);
  });

  it("names the records it had deleted when it stops halfway", async () => {
    const s = await deployed();
    const { deleteRecord } = s.zone.client;
    let calls = 0;
    s.zone.client.deleteRecord = async (zoneId, id) => {
      calls += 1;
      if (calls === 3) throw new OpsCrewError("PROVIDER_ERROR", "Cloudflare did not answer.");
      return deleteRecord(zoneId, id);
    };
    const applies = s.host.applies.length;
    await expect(destroy(s)).rejects.toMatchObject({
      code: "PROVIDER_ERROR",
      message:
        "Cloudflare did not answer. OpsCrew had already deleted MX example.com and CNAME autodiscover.example.com, and nothing else.",
      hint: expect.stringContaining("again to delete the rest"),
    });
    expect(s.host.applies).toHaveLength(applies);
  });

  it("deletes nothing when the DNS removal is refused", async () => {
    let refuse = false;
    const s = await deployed({ answer: () => !refuse });
    refuse = true;
    const before = s.zone.all.length;
    const applies = s.host.applies.length;
    await expect(destroy(s)).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
    expect(s.zone.all).toHaveLength(before);
    expect(s.host.applies).toHaveLength(applies);
  });
});
