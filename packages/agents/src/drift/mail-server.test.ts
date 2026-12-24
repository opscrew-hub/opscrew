import { MailcowFactsSchema } from "@opscrew/connector-ssh-host";
import { findExecutable } from "@opscrew/core";
import { MAILCOW } from "@opscrew/iac-templates";
import { setMailServerEnabledForTests } from "@opscrew/plan-schema/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type MailProject, mailProject } from "../provision/__fixtures__/mail-server";
import { runProvision } from "../provision/run";
import { ED25519_FINGERPRINT, filteredFacts } from "../testing";
import { mailcowDifferences } from "./mail-server";
import { runDrift } from "./run";

let close: () => void;
beforeAll(() => {
  close = setMailServerEnabledForTests(true);
});
afterAll(() => close());

const FACTS = {
  problems: [],
  folder: "ours",
  installed: true,
  running: true,
  secured: true,
  published: "refused",
  ports: "open",
  domainReady: true,
  version: MAILCOW.tag,
  containers: [{ service: "nginx-mailcow", state: "running", health: "none" }],
};
const differences = (over: object = {}) =>
  mailcowDifferences(MailcowFactsSchema.parse({ ...FACTS, ...over })).map((d) => [
    d.area,
    d.restoredByProvision,
  ]);

/** `drift` of a mail server provisioned with fakes, after `change`. */
async function drift(change: (s: MailProject) => void) {
  const s = await mailProject();
  await runProvision(s.deps, { services: s.services, hostKey: ED25519_FINGERPRINT });
  s.engine.changes = [];
  change(s);
  return runDrift(s.deps, { services: s.services });
}

describe("drift of a mail server (FR-10313)", () => {
  it("accepts the pinned release and a newer one, and reports an older one", () => {
    expect(differences()).toEqual([]);
    expect(differences({ version: "2099-01" })).toEqual([]);
    expect(differences({ version: "2020-01" })).toEqual([["mailcow-install", false]]);
  });

  it("reports the published password, closed ports and stopped containers", () => {
    expect(differences({ published: "accepted", ports: "closed" })).toEqual([
      ["mailcow-admin", true],
      ["mailcow-open", true],
    ]);
    expect(
      differences({ containers: [{ service: "a-mailcow", state: "exited", health: "none" }] }),
    ).toEqual([["mailcow-install", false]]);
    expect(differences({ installed: false })).toEqual([["mailcow-install", true]]);
  });

  it.skipIf(!findExecutable("git"))("finds nothing right after provision", async () => {
    const report = await drift(() => undefined);
    expect(report.host?.differences ?? []).toEqual([]);
    expect(report.files).toEqual({ changed: [], created: [] });
  });

  it.skipIf(!findExecutable("git"))("never calls the mail server a website (108)", async () => {
    const report = await drift((s) => {
      s.host.facts = { ...s.host.facts, webFilter: filteredFacts(["173.245.48.0/20"]) };
    });
    expect(report.host?.differences.find((d) => d.area === "web-filter")?.detail).toBe(
      "OpsCrew's web filter is still on the server, although no app on it is served directly behind Cloudflare's proxy.",
    );
  });

  it.skipIf(!findExecutable("git"))("names snapshots that are not set up as planned", async () => {
    const report = await drift((s) => {
      s.mailcow.snapshots = "none none none 0";
    });
    expect(report.host?.differences.map((d) => [d.area, d.restoredByProvision])).toEqual([
      ["mailcow-snapshots", true],
    ]);
  });

  it.skipIf(!findExecutable("git"))("names a mail record that is gone or changed", async () => {
    const report = await drift((s) => {
      s.zone.all.splice(
        s.zone.all.findIndex((r) => r.type === "MX"),
        1,
      );
    });
    expect(report.host?.differences.map((d) => d.detail)).toEqual([
      "The MX record at example.com is missing.",
    ]);
  });
});
