import type { ApprovalRequest, CommandRunner } from "@opscrew/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  type ApprovalPrompts,
  FlagConfirmation,
  InteractiveApprovalHandler,
  MaintenanceWindowApproval,
  NonInteractiveApprovalHandler,
  namesFile,
  withReplacedFiles,
  withServerLost,
  withServerRepair,
  withSharedSecretsConsent,
} from "./approval";
import type { CliContext } from "./context";

const HASH = "ab".repeat(32);
const OTHER = "cd".repeat(32);
const clock = { now: () => new Date("2026-10-11T09:00:00.000Z") };

const apply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
  kind: "iac-apply",
  title: "Create 4 resources on Hetzner Cloud",
  details: "+ hcloud_server.app",
  planHash: HASH,
  ...overrides,
});

describe("NonInteractiveApprovalHandler", () => {
  const handler = (approvePlanHash?: string) =>
    new NonInteractiveApprovalHandler({
      ...(approvePlanHash === undefined ? {} : { approvePlanHashes: [approvePlanHash] }),
      approver: "--approve flag",
      clock,
    });

  it("approves an iac-apply whose plan hash matches --approve, case-insensitively", async () => {
    const decision = await handler(HASH.toUpperCase()).request(apply());
    expect(decision).toEqual({
      approved: true,
      approver: "--approve flag",
      decidedAt: "2026-10-11T09:00:00.000Z",
    });
  });

  it("refuses a kind no hash approves without offering --approve, even with a matching hash", async () => {
    const request = apply({
      kind: "remote-exec",
      title: "Copy db to its standby on server standby",
    });
    const decision = await handler(HASH).request(request);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(
      '"Copy db to its standby on server standby" needs a human approval and this run is not interactive. Run the command in an interactive terminal to review and approve it.',
    );
  });

  it("approves only the exact online Postgres restore rehearsal and its hash", async () => {
    const request = apply({
      kind: "remote-exec",
      title: "Rehearse the PostgreSQL extension upgrade for db",
    });
    expect((await handler(HASH).request(request)).approved).toBe(true);
    expect((await handler(OTHER).request(request)).approved).toBe(false);
    expect((await handler().request(request)).approved).toBe(false);
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    expect((await yes.request(request)).approved).toBe(false);
    for (const title of [
      "Activate the PostgreSQL extension upgrade for db",
      request.title + " and restart",
    ]) {
      expect((await handler(HASH).request({ ...request, title })).approved).toBe(false);
    }
    expect(
      (await handler(HASH).request({ ...request, allowDestroy: true, confirmPhrase: "db" }))
        .approved,
    ).toBe(false);
  });

  it("refuses a different plan hash", async () => {
    const decision = await handler(OTHER).request(apply());
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/does not match/);
    expect(decision.reason).toMatch(/--approve <hash>/);
  });

  it("refuses when no hash or an invalid hash was given", async () => {
    for (const value of [undefined, "", "not-a-hash"]) {
      const decision = await handler(value).request(apply());
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/interactive terminal/);
      expect(decision.reason).toMatch(/--approve <hash>/);
    }
  });

  it("refuses an apply without a plan hash", async () => {
    const decision = await handler(HASH).request(apply({ planHash: undefined }));
    expect(decision.approved).toBe(false);
  });

  it("refuses destroys even when the hash matches", async () => {
    const decision = await handler(HASH).request(
      apply({ allowDestroy: true, confirmPhrase: "my-server" }),
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/interactive terminal/);
  });

  it("approves the GitHub secrets of a replaced token by their hash (opscrew rotate <token>)", async () => {
    const secrets = apply({ kind: "github-secrets", title: "Replace the token's copies" });
    expect((await handler(HASH).request(secrets)).approved).toBe(true);
    expect((await handler(OTHER).request(secrets)).approved).toBe(false);
  });

  it("refuses every other kind of request", async () => {
    for (const kind of ["repo-write", "git-push", "pull-request"] as const) {
      const decision = await handler(HASH).request({ kind, title: "Push", details: "" });
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/interactive terminal/);
      expect(decision.reason).not.toMatch(/--approve/);
    }
  });

  it("refuses a hand-edited repo-write under --yes with a file-appropriate message", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    const decision = await yes.request({
      kind: "repo-write",
      title: "Replace .github/workflows/opscrew-deploy.yml (edited by hand)",
      details: "diff",
      confirmPhrase: ".github/workflows/opscrew-deploy.yml",
    });
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("modified or unrecognized repository file");
    expect(decision.reason).toContain("--yes keeps your copy");
    expect(decision.reason).not.toContain("deletes or replaces resources");
  });
});

describe("NonInteractiveApprovalHandler with several --approve hashes (own servers)", () => {
  const THIRD = "ef".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: "--approve flag",
      clock,
    });
  const hostApply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "host-apply",
    title: "Apply the host plan to your server (5 changes)",
    details: `Host plan hash: ${OTHER}`,
    planHash: OTHER,
    ...overrides,
  });

  it("grants an infrastructure plan and a host plan when each hash is listed", async () => {
    const both = handler([HASH, OTHER.toUpperCase()]);
    expect((await both.request(apply())).approved).toBe(true);
    expect((await both.request(hostApply())).approved).toBe(true);
  });

  it("grants only the listed hashes", async () => {
    const onlyInfra = handler([HASH]);
    const refused = await onlyInfra.request(hostApply());
    expect(refused.approved).toBe(false);
    expect(refused.reason).toMatch(/does not match/);
    expect((await handler([OTHER]).request(apply())).approved).toBe(false);
    expect((await handler([THIRD]).request(hostApply())).approved).toBe(false);
  });

  it("refuses a host plan without a hash, or with an invalid --approve value", async () => {
    expect((await handler([OTHER]).request(hostApply({ planHash: undefined }))).approved).toBe(
      false,
    );
    const invalid = await handler([OTHER, "not-a-hash"]).request(hostApply());
    expect(invalid.approved).toBe(false);
    expect(invalid.reason).toMatch(/64-character/);
  });

  it("never grants a host plan through --yes", async () => {
    const yes = new NonInteractiveApprovalHandler({
      assumeYes: true,
      approver: "--yes flag",
      clock,
    });
    expect((await yes.request(hostApply())).approved).toBe(false);
    expect((await yes.request(apply())).approved).toBe(false);
    // --yes next to --approve still grants only the listed hash.
    expect((await handler([HASH], true).request(hostApply())).approved).toBe(false);
  });

  it("refuses a teardown host plan (typed app name) even when its hash is listed", async () => {
    const decision = await handler([OTHER]).request(
      hostApply({ allowDestroy: true, confirmPhrase: "shop" }),
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/typed confirmation/);
    const phraseOnly = await handler([OTHER]).request(hostApply({ confirmPhrase: "shop" }));
    expect(phraseOnly.approved).toBe(false);
  });
});

describe("NonInteractiveApprovalHandler with a stack plan (the user's Portainer)", () => {
  const STACK = "12".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
  const stackApply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "stack-apply",
    title: "Apply the stack plan to your Portainer (3 changes)",
    details: `Stack plan hash: ${STACK}`,
    planHash: STACK,
    ...overrides,
  });

  it("grants a stack plan only when its hash is listed with --approve", async () => {
    expect((await handler([HASH, STACK.toUpperCase()]).request(stackApply())).approved).toBe(true);
    const unlisted = await handler([HASH]).request(stackApply());
    expect(unlisted.approved).toBe(false);
    expect(unlisted.reason).toMatch(/stack plan's hash does not match/);
    expect((await handler([STACK]).request(stackApply({ planHash: undefined }))).approved).toBe(
      false,
    );
  });

  it("never grants a stack plan through --yes, with or without other hashes", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    expect((await yes.request(stackApply())).approved).toBe(false);
    expect((await handler([HASH], true).request(stackApply())).approved).toBe(false);
  });

  it("refuses a stack teardown (typed app name) even when its hash is listed", async () => {
    const decision = await handler([STACK]).request(
      stackApply({ allowDestroy: true, confirmPhrase: "shop" }),
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/typed confirmation/);
  });
});

describe("NonInteractiveApprovalHandler with a Cloudflare plan (OpsCrew's shared rules)", () => {
  const CLOUDFLARE = "34".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
  const cloudflareApply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "cloudflare-apply",
    title: "Apply the Cloudflare plan to OpsCrew's shared Cloudflare resources (2 changes)",
    details: `Cloudflare plan hash: ${CLOUDFLARE}`,
    planHash: CLOUDFLARE,
    ...overrides,
  });

  it("grants a Cloudflare plan only when its hash is listed with --approve", async () => {
    expect(
      (await handler([HASH, CLOUDFLARE.toUpperCase()]).request(cloudflareApply())).approved,
    ).toBe(true);
    const unlisted = await handler([HASH]).request(cloudflareApply());
    expect(unlisted.approved).toBe(false);
    expect(unlisted.reason).toContain("The Cloudflare plan's hash does not match --approve");
    expect(
      (await handler([CLOUDFLARE]).request(cloudflareApply({ planHash: undefined }))).approved,
    ).toBe(false);
  });

  it("never grants a Cloudflare plan through --yes, with or without other hashes", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    expect((await yes.request(cloudflareApply())).approved).toBe(false);
    expect((await handler([HASH], true).request(cloudflareApply())).approved).toBe(false);
  });

  it("refuses a Cloudflare plan that deletes OpsCrew's rule (typed app name) even when its hash is listed", async () => {
    const decision = await handler([CLOUDFLARE]).request(
      cloudflareApply({ allowDestroy: true, confirmPhrase: "shop" }),
    );
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/typed confirmation/);
  });
});

describe("NonInteractiveApprovalHandler with a promotion", () => {
  const PROMOTION = "56".repeat(32);
  const promote = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "promote",
    title: "Promote the image staging runs to prod",
    details: `Promotion hash: ${PROMOTION}`,
    planHash: PROMOTION,
    ...overrides,
  });

  it("grants a promotion only when its hash is listed with --approve", async () => {
    const listed = new NonInteractiveApprovalHandler({
      approvePlanHashes: [HASH, PROMOTION.toUpperCase()],
      approver: "--approve flag",
      clock,
    });
    expect((await listed.request(promote())).approved).toBe(true);
    const unlisted = new NonInteractiveApprovalHandler({
      approvePlanHashes: [HASH],
      approver: "--approve flag",
      clock,
    });
    const refused = await unlisted.request(promote());
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("The promotion's hash does not match --approve");
  });

  it("never grants a promotion through --yes, with or without other hashes", async () => {
    for (const approvePlanHashes of [[], [HASH]]) {
      const yes = new NonInteractiveApprovalHandler({
        assumeYes: true,
        approvePlanHashes,
        approver: "--yes flag",
        clock,
      });
      expect((await yes.request(promote())).approved).toBe(false);
    }
  });
});

describe("NonInteractiveApprovalHandler with a server reboot (opscrew reboot)", () => {
  const REBOOT = "78".repeat(32);
  const reboot = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "remote-exec",
    title: "Reboot the server shop-staging of staging at Hetzner Cloud",
    details: `Reboot the server…\n- Boot ID: 0f6d2c1e-8a4b-4c3d-9e2f-1a2b3c4d5e6f. This approval works once.\nPlan hash: ${REBOOT}`,
    planHash: REBOOT,
    ...overrides,
  });
  const handler = (hashes: string[]) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      approver: "--approve flag",
      clock,
    });

  it("grants a reboot bound to the server's boot ID only for its hash", async () => {
    expect((await handler([REBOOT]).request(reboot())).approved).toBe(true);
    const other = await handler([HASH]).request(reboot());
    expect(other.approved).toBe(false);
    expect(other.reason).toContain("does not match --approve");
  });

  it("leaves a reboot without the boot-ID binding to the terminal", async () => {
    const unbound = await handler([REBOOT]).request(
      reboot({ details: "Reboot the server…\nPlan hash: x" }),
    );
    expect(unbound.approved).toBe(false);
    expect(unbound.reason).toContain("Run the command in an interactive terminal");
    expect(unbound.reason).not.toContain("--approve");
  });

  it("never grants another remote-exec request, or one that deletes or needs a typed name", async () => {
    for (const request of [
      reboot({ title: "Run a command on shop-staging" }),
      reboot({ allowDestroy: true }),
      reboot({ confirmPhrase: "shop-staging" }),
    ]) {
      expect((await handler([REBOOT]).request(request)).approved).toBe(false);
    }
  });
});

describe("NonInteractiveApprovalHandler with app-control (opscrew start/stop/restart, T7905)", () => {
  const CTRL = "9a".repeat(32);
  const startReq = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "remote-exec",
    title: "Start the app shop-staging in staging",
    details: `Starts the selected containers.\n- Containers: 2 on 1 server. This approval works once: a deploy changes the hash.\nPlan hash: ${CTRL}`,
    planHash: CTRL,
    ...overrides,
  });
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: "--approve flag",
      clock,
    });

  it("grants start and restart for their exact hash, and never with --yes alone", async () => {
    expect((await handler([CTRL]).request(startReq())).approved).toBe(true);
    expect(
      (
        await handler([CTRL]).request(
          startReq({ title: "Restart the app shop-staging in staging" }),
        )
      ).approved,
    ).toBe(true);
    expect((await handler([], true).request(startReq())).approved).toBe(false);
    expect((await handler([HASH]).request(startReq())).approved).toBe(false);
  });

  it("refuses stop without FlagConfirmation (confirmPhrase requires --confirm)", async () => {
    const stopReq = startReq({
      title: "Stop the app shop-staging in staging",
      confirmPhrase: "shop-staging",
    });
    expect((await handler([CTRL]).request(stopReq)).approved).toBe(false);
  });
});

describe("NonInteractiveApprovalHandler with a test email (opscrew mail test)", () => {
  const MAIL = "5c".repeat(32);
  const request = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "remote-exec",
    title: "Send one test email from shop in prod",
    details: `One container sends one email.\nPlan hash: ${MAIL}`,
    planHash: MAIL,
    ...overrides,
  });
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: "--approve flag",
      clock,
    });

  it("grants it for its exact hash only, and never with --yes alone", async () => {
    expect((await handler([MAIL]).request(request())).approved).toBe(true);
    expect((await handler([HASH]).request(request())).approved).toBe(false);
    expect((await handler([], true).request(request())).approved).toBe(false);
    const unbound = request({ details: "One container sends one email." });
    expect((await handler([MAIL]).request(unbound)).approved).toBe(false);
  });
});

describe("NonInteractiveApprovalHandler with a Pages plan (a GitHub Pages site)", () => {
  const PAGES = "78".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
  const pagesApply = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
    kind: "pages-apply",
    title: "Apply the Pages plan to example-app's GitHub Pages site (2 changes)",
    details: `Pages plan hash: ${PAGES}`,
    planHash: PAGES,
    ...overrides,
  });

  it("grants a Pages plan only when its hash is listed with --approve", async () => {
    expect((await handler([HASH, PAGES.toUpperCase()]).request(pagesApply())).approved).toBe(true);
    const unlisted = await handler([HASH]).request(pagesApply());
    expect(unlisted.approved).toBe(false);
    expect(unlisted.reason).toContain("The Pages plan's hash does not match --approve");
    expect((await handler([PAGES]).request(pagesApply({ planHash: undefined }))).approved).toBe(
      false,
    );
  });

  it("never grants a Pages plan through --yes, with or without other hashes", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    const refused = await yes.request(pagesApply());
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("No plan hash was approved");
    expect((await handler([HASH], true).request(pagesApply())).approved).toBe(false);
  });

  it("refuses a Pages plan that deletes (typed app name) even when its hash is listed", async () => {
    for (const assumeYes of [false, true]) {
      const decision = await handler([PAGES], assumeYes).request(
        pagesApply({ allowDestroy: true, confirmPhrase: "example-app" }),
      );
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/typed confirmation/);
    }
  });
});

describe("NonInteractiveApprovalHandler with hosting plans (a hosting account)", () => {
  const AGENT = "9a".repeat(32);
  const APP = "9b".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
  const hostingApply = (planHash: string, overrides: Partial<ApprovalRequest> = {}) =>
    ({
      kind: "hosting-apply",
      title: "Apply hosting plan A to the cPanel account user at panel.example.com (3 changes)",
      details: `Hosting plan hash: ${planHash}`,
      planHash,
      ...overrides,
    }) satisfies ApprovalRequest;

  it("grants plan A and plan B each only when its own hash is listed with --approve", async () => {
    const both = handler([AGENT, APP.toUpperCase()]);
    expect((await both.request(hostingApply(AGENT))).approved).toBe(true);
    expect((await both.request(hostingApply(APP))).approved).toBe(true);
    const onlyA = handler([AGENT]);
    expect((await onlyA.request(hostingApply(AGENT))).approved).toBe(true);
    const refused = await onlyA.request(hostingApply(APP));
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("The hosting plan's hash does not match --approve");
    expect((await both.request(hostingApply(APP, { planHash: undefined }))).approved).toBe(false);
  });

  it("never grants a hosting plan through --yes, with or without other hashes", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    const refused = await yes.request(hostingApply(AGENT));
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("No plan hash was approved");
    expect((await handler([HASH], true).request(hostingApply(AGENT))).approved).toBe(false);
  });

  it("refuses a hosting plan that deletes (typed hostname) even when its hash is listed", async () => {
    for (const assumeYes of [false, true]) {
      const decision = await handler([AGENT], assumeYes).request(
        hostingApply(AGENT, { allowDestroy: true, confirmPhrase: "app.example.com" }),
      );
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/typed confirmation/);
    }
  });
});

describe("NonInteractiveApprovalHandler with Kubernetes plans (k8s-apply)", () => {
  const K8S = "7c".repeat(32);
  const OTHER = "7d".repeat(32);
  const handler = (hashes: string[], assumeYes = false) =>
    new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
  const k8sApply = (planHash: string, overrides: Partial<ApprovalRequest> = {}) =>
    ({
      kind: "k8s-apply",
      title: "Apply Kubernetes plan to namespace prod-app (4 manifests)",
      details: `Kubernetes plan hash: ${planHash}`,
      planHash,
      ...overrides,
    }) satisfies ApprovalRequest;

  it("grants k8s-apply only when its exact hash is listed with --approve", async () => {
    expect((await handler([K8S.toUpperCase()]).request(k8sApply(K8S))).approved).toBe(true);
    const refused = await handler([OTHER]).request(k8sApply(K8S));
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("The Kubernetes plan's hash does not match --approve");
    expect((await handler([K8S]).request(k8sApply(K8S, { planHash: undefined }))).approved).toBe(
      false,
    );
  });

  it("never grants a Kubernetes plan through --yes", async () => {
    const yes = new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes", clock });
    const refused = await yes.request(k8sApply(K8S));
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain("No plan hash was approved");
    expect((await handler([OTHER], true).request(k8sApply(K8S))).approved).toBe(false);
  });

  it("refuses a destructive Kubernetes plan even when its hash is listed", async () => {
    for (const assumeYes of [false, true]) {
      const decision = await handler([K8S], assumeYes).request(
        k8sApply(K8S, { allowDestroy: true, confirmPhrase: "prod-app" }),
      );
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/typed confirmation/);
    }
  });
});

describe("NonInteractiveApprovalHandler with --yes", () => {
  const handler = new NonInteractiveApprovalHandler({
    assumeYes: true,
    approver: "--yes flag",
    clock,
  });

  it("approves changing GitHub settings, like storing GitHub secrets", async () => {
    const request = { kind: "github-settings", title: "Create staging", details: "" } as const;
    expect(await handler.request(request)).toMatchObject({ approved: true });
    const without = new NonInteractiveApprovalHandler({ approver: "--approve flag", clock });
    const refused = await without.request(request);
    expect(refused.approved).toBe(false);
    expect(refused.reason).toMatch(/interactive terminal/);
  });

  it("approves writing files, storing secrets, pushing and opening a pull request", async () => {
    for (const kind of ["repo-write", "github-secrets", "git-push", "pull-request"] as const) {
      const decision = await handler.request({ kind, title: kind, details: "" });
      expect(decision, kind).toMatchObject({ approved: true, approver: "--yes flag" });
    }
  });

  it("never approves an infrastructure apply, a host plan, a changed host key or a tool call", async () => {
    expect((await handler.request(apply())).approved).toBe(false);
    expect((await handler.request(apply({ kind: "host-apply" }))).approved).toBe(false);
    for (const kind of ["remote-exec", "tool-call"] as const) {
      expect((await handler.request({ kind, title: kind, details: "" })).approved).toBe(false);
    }
  });

  it("never buys a domain or changes its settings", async () => {
    for (const kind of ["domain-purchase", "domain-settings"] as const) {
      const decision = await handler.request({
        kind,
        title: kind,
        details: "",
        ...(kind === "domain-purchase" ? { confirmPhrase: "shopapp.com" } : {}),
      });
      expect(decision.approved, kind).toBe(false);
      expect(decision.reason).toMatch(/interactive terminal/);
    }
  });

  it("never approves anything that needs a typed confirmation", async () => {
    const decision = await handler.request({
      kind: "repo-write",
      title: "Overwrite",
      details: "",
      confirmPhrase: "shop",
    });
    expect(decision.approved).toBe(false);
  });
});

describe("InteractiveApprovalHandler", () => {
  const gitRunner = (name: string, exitCode = 0): CommandRunner => ({
    run: vi.fn(async () => ({ exitCode, stdout: `${name}\n`, stderr: "" })),
  });

  const setup = (prompts: Partial<ApprovalPrompts>, runner = gitRunner("Ada Lovelace")) => {
    const out: string[] = [];
    const fullPrompts: ApprovalPrompts = {
      confirm: vi.fn(async () => true),
      text: vi.fn(async () => ""),
      isCancel: (value: unknown): value is symbol => typeof value === "symbol",
      ...prompts,
    };
    const handler = new InteractiveApprovalHandler({
      stdout: (text) => out.push(text),
      runner,
      prompts: fullPrompts,
      clock,
      osUserName: () => "os-user",
    });
    return { handler, out, prompts: fullPrompts };
  };

  it("prints the request summary and approves on confirm, naming the git user", async () => {
    const { handler, out, prompts } = setup({ confirm: vi.fn(async () => true) });
    const decision = await handler.request(
      apply({
        costDelta: { amount: 4.51, currency: "EUR" },
        policy: [
          {
            policyId: "fw",
            title: "SSH open to the world",
            severity: "high",
            passed: false,
            message: "Restrict port 22.",
            resource: "hcloud_firewall.app",
          },
          { policyId: "ok", title: "Backups on", severity: "low", passed: true, message: "" },
        ],
      }),
    );
    const printed = out.join("");
    expect(printed).toContain("Create 4 resources on Hetzner Cloud");
    expect(printed).toContain("+ hcloud_server.app");
    expect(printed).toContain("SSH open to the world");
    expect(printed).toContain("Restrict port 22.");
    expect(printed).not.toContain("Backups on");
    expect(printed).toContain("+€4.51");
    expect(prompts.confirm).toHaveBeenCalledOnce();
    expect(prompts.text).not.toHaveBeenCalled();
    expect(decision).toEqual({
      approved: true,
      approver: "Ada Lovelace",
      decidedAt: "2026-10-11T09:00:00.000Z",
    });
  });

  it("refuses when the user declines or cancels", async () => {
    const declined = await setup({ confirm: vi.fn(async () => false) }).handler.request(apply());
    expect(declined.approved).toBe(false);
    const cancelled = await setup({ confirm: vi.fn(async () => Symbol("cancel")) }).handler.request(
      apply(),
    );
    expect(cancelled.approved).toBe(false);
    expect(cancelled.reason).toMatch(/cancel/);
  });

  it("requires the exact confirmation phrase when one is set", async () => {
    const request = apply({ allowDestroy: true, confirmPhrase: "my-server" });
    const ok = setup({ text: vi.fn(async () => " my-server ") });
    const approved = await ok.handler.request(request);
    expect(ok.prompts.confirm).not.toHaveBeenCalled();
    expect(approved).toMatchObject({ approved: true, confirmation: "my-server" });

    const wrong = await setup({ text: vi.fn(async () => "yes") }).handler.request(request);
    expect(wrong).toMatchObject({ approved: false, confirmation: "yes" });
    expect(wrong.reason).toMatch(/did not match/);

    const cancelled = await setup({ text: vi.fn(async () => Symbol("cancel")) }).handler.request(
      request,
    );
    expect(cancelled.approved).toBe(false);
  });

  it("falls back to the OS user name when git has no user.name", async () => {
    const noName = await setup({}, gitRunner("", 1)).handler.request(apply());
    expect(noName.approver).toBe("os-user");
    const noGit: CommandRunner = {
      run: async () => {
        throw new Error("spawn git ENOENT");
      },
    };
    const missing = await setup({}, noGit).handler.request(apply());
    expect(missing.approver).toBe("os-user");
  });
});

/** A base handler that refuses everything, as `base`. */
const base = {
  request: async () => ({ approved: false, approver: "base", decidedAt: "" }),
};

describe("FlagConfirmation for a deletion bound to no plan (a moved service's old copy)", () => {
  const deletion: ApprovalRequest = {
    kind: "remote-exec",
    title: "Delete the old copy of db and its data on the app's server",
    details: "docker run … rm -rf /d/db",
    allowDestroy: true,
    confirmPhrase: "db",
  };
  const handler = (confirmed: boolean, interactive = false) =>
    new FlagConfirmation(base, {
      kinds: ["remote-exec"],
      what: "deleting the moved service's old copy",
      names: confirmed ? ["db"] : [],
      hashes: [],
      interactive,
      print: () => undefined,
      clock,
    });

  it("approves it with --confirm <service> alone", async () => {
    const decision = await handler(true).request(deletion);
    expect(decision).toMatchObject({ approved: true, confirmation: "db" });
  });

  it("refuses it in a script without --confirm, naming the flag", async () => {
    const decision = await handler(false).request(deletion);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("add --confirm db, or run the command in a terminal");
  });

  it("refuses another name, and leaves a terminal's question to the base handler", async () => {
    const other = await handler(true).request({ ...deletion, confirmPhrase: "cache" });
    expect(other.approved).toBe(false);
    expect((await handler(false, true).request(deletion)).approver).toBe("base");
  });
});

describe("FlagConfirmation for non-destructive hash-bound standing approval (crash-loop controller)", () => {
  const standing: ApprovalRequest = {
    kind: "host-apply",
    title: "Install crash-loop rollback controller on shop (production)",
    details: `Host plan hash: ${HASH}\nStanding approval disclosure...`,
    planHash: HASH,
    confirmPhrase: "shop-production",
  };
  const make = (names: string[], hashes: string[], assumeYes = false) => {
    const printed: string[] = [];
    const inner = new NonInteractiveApprovalHandler({
      approvePlanHashes: hashes,
      ...(assumeYes ? { assumeYes: true } : {}),
      approver: assumeYes ? "--yes flag" : "--approve flag",
      clock,
    });
    return {
      printed,
      handler: new FlagConfirmation(inner, {
        kinds: ["host-apply"],
        what: "a plan that deletes or replaces resources",
        names,
        hashes,
        interactive: false,
        print: (text) => printed.push(text),
        clock,
        showInScript: true,
      }),
    };
  };

  it("approves with matching --approve <hash> and --confirm <app>-<env> without allowDestroy", async () => {
    const { handler, printed } = make(["shop-production"], [HASH]);
    const decision = await handler.request(standing);
    expect(decision).toMatchObject({ approved: true, confirmation: "shop-production" });
    expect(printed.join("")).toContain("Standing approval disclosure...");
    expect(printed.join("")).toContain("--confirm shop-production");
  });

  it("refuses --yes, missing --confirm, wrong --confirm, or wrong/missing --approve", async () => {
    const yesOnly = await make([], [], true).handler.request(standing);
    expect(yesOnly.approved).toBe(false);
    expect(yesOnly.reason).toContain("--confirm shop-production");
    expect(yesOnly.reason).not.toContain("deletes or replaces resources");

    const hashOnly = await make([], [HASH]).handler.request(standing);
    expect(hashOnly.approved).toBe(false);
    expect(hashOnly.reason).toContain("--confirm shop-production");

    const wrongConfirm = await make(["shop"], [HASH]).handler.request(standing);
    expect(wrongConfirm.approved).toBe(false);
    expect(wrongConfirm.reason).toContain("--confirm shop-production");

    const wrongHash = await make(["shop-production"], [OTHER]).handler.request(standing);
    expect(wrongHash.approved).toBe(false);
    expect(wrongHash.reason).toContain(`--approve and that plan's hash ${HASH}`);

    const noHash = await make(["shop-production"], []).handler.request(standing);
    expect(noHash.approved).toBe(false);
    expect(noHash.reason).toContain("--approve");
  });
});

describe("MaintenanceWindowApproval (--allow-downtime)", () => {
  const window: ApprovalRequest = {
    kind: "remote-exec",
    title: "Maintenance window: stop shop and move db from the app's server to server data",
    details: "…",
  };
  const handler = (interactive: boolean) =>
    new MaintenanceWindowApproval(base, { interactive, print: () => undefined, clock });

  it("approves only the window in a script", async () => {
    expect(await handler(false).request(window)).toMatchObject({
      approved: true,
      approver: "--allow-downtime flag",
    });
    const hostKey = await handler(false).request({ ...window, title: "Trust the new host key" });
    expect(hostKey.approver).toBe("base");
    const plan = await handler(false).request({ ...apply(), title: window.title });
    expect(plan.approver).toBe("base");
  });

  it("leaves the window to the terminal's question", async () => {
    expect((await handler(true).request(window)).approver).toBe("base");
  });
});

describe("withServerRepair (a new server's restart, --confirm <app>; its install, with --approve)", () => {
  const install: ApprovalRequest = {
    kind: "remote-exec",
    title: "Install the new Contabo server shop again",
    details:
      "The server at 203.0.113.10 did not finish its first-boot setup: the package install failed.",
    planHash: HASH,
    allowDestroy: true,
    confirmPhrase: "shop",
  };
  const restart: ApprovalRequest = {
    kind: "remote-exec",
    title: "Restart the new Contabo server shop",
    details: "The server at 203.0.113.10 did not open SSH within 5 minutes.",
    confirmPhrase: "shop",
  };
  const handler = (names: string[], hashes: string[] = [], interactive = false) => {
    const printed: string[] = [];
    const ctx = { isInteractive: interactive, stdout: (text: string) => printed.push(text) };
    return {
      printed,
      handler: withServerRepair(ctx as unknown as CliContext, { names, hashes }, base, clock),
    };
  };

  it("approves the restart with --confirm <app>, the install with its hash too, showing each", async () => {
    const { handler: confirmed, printed } = handler(["shop"], [HASH]);
    for (const request of [install, restart]) {
      expect(await confirmed.request(request)).toMatchObject({
        approved: true,
        confirmation: "shop",
      });
    }
    expect(printed.join("")).toContain(install.details);
    expect(printed.join("")).toContain(
      "✓ Install the new Contabo server shop again (confirmed with --confirm shop)",
    );
    // Another hash, or none, does not approve the install; the restart needs none.
    const named = handler(["shop"], [OTHER]).handler;
    const refused = await named.request(install);
    expect(refused.approved).toBe(false);
    expect(refused.reason).toContain(`only together with --approve and that plan's hash ${HASH}`);
    expect((await handler(["shop"]).handler.request(restart)).approved).toBe(true);
  });

  it("refuses them in a script without --confirm, naming the flags", async () => {
    const decision = await handler([], [HASH]).handler.request(install);
    expect(decision.approved).toBe(false);
    expect(decision.reason).toBe(
      "repairing the new server needs shop typed to confirm: add --confirm shop (with --approve and the plan's hash), or run the command in a terminal",
    );
    expect((await handler([]).handler.request(restart)).approved).toBe(false);
  });

  it("leaves a terminal's question and every other request to the base handler", async () => {
    expect((await handler([], [], true).handler.request(install)).approver).toBe("base");
    const hostKey = { ...restart, title: "Trust the server's new SSH host key" };
    expect((await handler(["shop"]).handler.request(hostKey)).approver).toBe("base");
  });
});

describe("withReplacedFiles (--confirm <path>)", () => {
  const WORKFLOW = ".github/workflows/opscrew-deploy.yml";
  const SCRIPT = "opscrew/deploy-steps/deploy-upload.sh";
  const replace: ApprovalRequest = {
    kind: "repo-write",
    title: `Replace ${WORKFLOW} (edited by hand)`,
    details: "-my line\n+OpsCrew's line",
    confirmPhrase: WORKFLOW,
  };
  const handler = (paths: string[], options: { interactive?: boolean } = {}) => {
    const printed: string[] = [];
    const ctx = {
      isInteractive: options.interactive ?? false,
      stdout: (text: string) => printed.push(text),
    } as unknown as CliContext;
    const under =
      options.interactive === true
        ? base
        : new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes flag", clock });
    return { printed, handler: withReplacedFiles(ctx, paths, under, clock) };
  };

  it("replaces the file a script names, after showing the change", async () => {
    const { handler: named, printed } = handler([WORKFLOW]);
    expect(await named.request(replace)).toMatchObject({ approved: true, confirmation: WORKFLOW });
    expect(printed.join("")).toContain(replace.details);
  });

  it("never replaces one by --yes or another path, and names the flag to add", async () => {
    for (const paths of [[], [SCRIPT]]) {
      const { handler: unnamed, printed } = handler(paths);
      const decision = await unnamed.request(replace);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain(`--confirm ${WORKFLOW}`);
      expect(decision.reason).toContain("--yes keeps it");
      expect(printed.join("")).toContain(replace.details);
    }
  });

  it("needs every path of a request that names several", async () => {
    const both = { ...replace, confirmPhrase: `${WORKFLOW} ${SCRIPT}` };
    const one = await handler([WORKFLOW]).handler.request(both);
    expect(one.approved).toBe(false);
    expect(one.reason).toContain(`--confirm ${SCRIPT}`);
    expect((await handler([WORKFLOW, SCRIPT]).handler.request(both)).approved).toBe(true);
  });

  it("asks in a terminal for a file no --confirm names, and leaves other requests alone", async () => {
    const asked = await handler([SCRIPT], { interactive: true }).handler.request(replace);
    expect(asked.approver).toBe("base");
    const { confirmPhrase: _, ...plain } = replace;
    expect((await handler([WORKFLOW]).handler.request(plain)).approver).toBe("--yes flag");
    const deletes = { ...replace, kind: "iac-apply" as const };
    expect((await handler([WORKFLOW]).handler.request(deletes)).approved).toBe(false);
  });

  it("asks once in a terminal for the files a run needs, then shows each change", async () => {
    const early = { ...replace, confirmPhrase: `${WORKFLOW} ${SCRIPT}` };
    const change = (path: string) => ({
      ...replace,
      confirmPhrase: path,
      artifacts: [{ path, digest: `sha256:${HASH}` }],
    });
    const printed: string[] = [];
    const stdout = (text: string) => void printed.push(text);
    const typed: string[] = [];
    const person = new InteractiveApprovalHandler({
      stdout,
      runner: { run: async () => ({ exitCode: 0, stdout: "Ana\n", stderr: "" }) },
      prompts: {
        confirm: async () => false,
        text: async () => typed.shift() ?? "",
        isCancel: (value): value is symbol => typeof value === "symbol",
      },
      clock,
    });
    const ctx = { isInteractive: true, stdout } as unknown as CliContext;
    const terminal = withReplacedFiles(ctx, [], person, clock);
    // Not agreed before: asked for this change.
    expect((await terminal.request(change(WORKFLOW))).approved).toBe(false);
    typed.push(early.confirmPhrase);
    expect((await terminal.request(early)).approved).toBe(true);
    // Nothing more is typed, so a second question would be refused.
    printed.length = 0;
    for (const path of [WORKFLOW, SCRIPT]) {
      expect(await terminal.request(change(path))).toMatchObject({
        approved: true,
        approver: "path typed earlier in this run",
        confirmation: path,
      });
    }
    expect(printed.join("").split(replace.details)).toHaveLength(3);
    expect((await terminal.request(change("opscrew/deploy-steps/other.sh"))).approved).toBe(false);
  });

  it("tells a file's path from every other name --confirm takes", () => {
    for (const path of [
      WORKFLOW,
      SCRIPT,
      ".gitlab-ci.yml",
      "bitbucket-pipelines.yml",
      "ci/deploy.yml",
      "ci/deploy.yaml",
    ]) {
      expect(namesFile(path), path).toBe(true);
    }
    for (const name of ["shop", "shop-db", "shop-prod", "acme/shop", "example.com", "MX"]) {
      expect(namesFile(name), name).toBe(false);
    }
  });
});

describe("withSharedSecretsConsent (--confirm <workspace>/<repository>)", () => {
  const consent: ApprovalRequest = {
    kind: "github-secrets",
    title: "Let everyone who can push read secrets stored in Bitbucket Cloud for acme/shop",
    details: "Everyone who can push to acme/shop will be able to read these secrets.",
    confirmPhrase: "acme/shop",
  };
  const handler = (names: string[], options: { interactive?: boolean; yes?: boolean } = {}) => {
    const printed: string[] = [];
    const ctx = {
      isInteractive: options.interactive ?? false,
      stdout: (text: string) => printed.push(text),
    } as unknown as CliContext;
    const under =
      options.yes === true
        ? new NonInteractiveApprovalHandler({ assumeYes: true, approver: "--yes flag", clock })
        : base;
    return { printed, handler: withSharedSecretsConsent(ctx, names, under, clock) };
  };

  it("grants it in a script by the repository's name, after showing what it means", async () => {
    const { handler: named, printed } = handler(["acme/shop"]);
    expect(await named.request(consent)).toMatchObject({
      approved: true,
      confirmation: "acme/shop",
    });
    expect(printed.join("")).toContain(consent.details);
  });

  it("never grants it by --yes or another name, and names the flag to add", async () => {
    for (const names of [[], ["acme/other"]]) {
      const decision = await handler(names, { yes: true }).handler.request(consent);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toContain("--confirm acme/shop");
    }
  });

  it("leaves a terminal's question and every other request to the base handler", async () => {
    const asked = await handler([], { interactive: true }).handler.request(consent);
    expect(asked.approver).toBe("base");
    const other = { ...consent, title: "Store OPSCREW_HOST" };
    expect((await handler(["acme/shop"]).handler.request(other)).approver).toBe("base");
  });
});

describe("withServerLost (retarget --server-lost: --approve <hash> with --confirm app)", () => {
  const lost: ApprovalRequest = {
    kind: "remote-exec",
    title: "The app's server is lost: set shop up again without it",
    details: "Your old server is given up. Db: lost.",
    planHash: HASH,
    allowDestroy: true,
    confirmPhrase: "app",
  };
  const handler = (names: string[], hashes: string[], interactive = false) => {
    const printed: string[] = [];
    const ctx = { isInteractive: interactive, stdout: (text: string) => printed.push(text) };
    return {
      printed,
      handler: withServerLost(ctx as unknown as CliContext, { names, hashes }, base, clock),
    };
  };

  it("takes the hash and the name together, and shows what is given up", async () => {
    const both = handler(["app"], [HASH]);
    expect(await both.handler.request(lost)).toMatchObject({ approved: true, confirmation: "app" });
    expect(both.printed.join("")).toContain(lost.details);
    for (const [names, hashes] of [
      [["app"], []],
      [["app"], [OTHER]],
      [[], [HASH]],
      [["shop"], [HASH]],
    ] as [string[], string[]][]) {
      const refused = handler(names, hashes);
      expect((await refused.handler.request(lost)).approved).toBe(false);
      // A script reads what it would approve before it does.
      expect(refused.printed.join("")).toContain(lost.details);
    }
  });

  it("leaves a terminal's question and every other request to the base handler", async () => {
    expect((await handler([], [], true).handler.request(lost)).approver).toBe("base");
    const other = { ...lost, title: "Trust the server's new SSH host key" };
    expect((await handler(["app"], [HASH]).handler.request(other)).approver).toBe("base");
  });
});
