import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RUN_REPORT_SCHEMA_VERSION, type RunReport } from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { isSecretEnvName } from "./env";
import { Redactor } from "./redact";
import {
  countValidCostEntriesSync,
  firstLineOf,
  RunReportSchema,
  redactRunReport,
  summarizeRunCosts,
  validateSealedKeyPair,
  writeRunReport,
} from "./report";
import { fakeSecret } from "./testing/fake-secrets";

describe("report.json v1 (Feature 041)", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  function sampleReport(overrides: Partial<RunReport> = {}): RunReport {
    return {
      schemaVersion: RUN_REPORT_SCHEMA_VERSION,
      op: "provision",
      environment: "prod",
      opscrewVersion: "0.2.13-dev",
      startedAt: "2026-11-27T09:00:00.000Z",
      finishedAt: "2026-11-27T09:00:15.000Z",
      status: "needs-approval",
      summary: "Planned 1 change.",
      plans: [
        {
          kind: "iac-apply",
          title: "Create 2 resources",
          details: "Create server and firewall",
          planHash: "a".repeat(64),
          allowDestroy: false,
          needsConfirm: false,
          costDelta: { amount: 4.5, currency: "EUR" },
          policy: [
            {
              policyId: "SEC-001",
              title: "Firewall attached",
              severity: "high",
              passed: true,
              message: "Attached.",
            },
          ],
          approved: false,
        },
      ],
      changes: [],
      secrets: [
        {
          name: "OPSCREW_APP_ENV",
          keyId: "key-123",
          encryptedValue: Buffer.from("sealed-ciphertext").toString("base64"),
          place: { kind: "environment", environment: "production" },
        },
      ],
      deletedSecrets: [],
      costs: summarizeRunCosts([]),
      nextSteps: ["Approve hash to apply."],
      ...overrides,
    };
  }

  it("summarizes AI cost entries overall and per model in deterministic order", () => {
    const summary = summarizeRunCosts([
      { at: "2026-11-27T09:00:01Z", phase: "analyze", model: "claude-sonnet-4-6", costUsd: 0.0125 },
      { at: "2026-11-27T09:00:05Z", phase: "adapt", model: "claude-opus-5-5", costUsd: 0.04 },
      { at: "2026-11-27T09:00:08Z", phase: "analyze", model: "claude-sonnet-4-6", costUsd: 0.01 },
      { at: "2026-11-27T09:00:09Z", phase: "design", costUsd: 0.002 },
    ]);

    expect(summary.totalUsd).toBe(0.0645);
    expect(summary.byModel).toEqual([
      { model: "claude-opus-5-5", costUsd: 0.04, calls: 1 },
      { model: "claude-sonnet-4-6", costUsd: 0.0225, calls: 2 },
      { model: "unknown", costUsd: 0.002, calls: 1 },
    ]);
    expect(summary.entries).toHaveLength(4);
  });

  it("redacts every non-ciphertext field before writing report.json", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-report-test-"));
    dirs.push(dir);
    const secret = fakeSecret("anthropic-key");
    const redactor = new Redactor();
    redactor.addLiteral(secret, "test-secret");

    const file = path.join(dir, "nested", "report.json");
    const report = sampleReport({
      status: "failed",
      summary: `Failed with ${secret}`,
      plans: [
        {
          kind: "iac-apply",
          title: `Plan leaking ${secret}`,
          details: `Details leaking ${secret}`,
          allowDestroy: false,
          needsConfirm: false,
          approved: false,
          reason: `Reason leaking ${secret}`,
        },
      ],
      changes: [`Changed ${secret}`],
      failure: {
        code: "ENGINE_FAILED",
        step: "provision",
        firstLine: `Line 1 ${secret}\nLine 2 stack trace`,
        hint: `Hint ${secret}`,
      },
      nextSteps: [`Next step ${secret}`],
    });

    await writeRunReport(file, report, redactor);
    const raw = await readFile(file, "utf8");
    expect(raw).not.toContain(secret);

    const parsed = RunReportSchema.parse(JSON.parse(raw));
    expect(parsed.failure?.firstLine).toBe("Line 1 [REDACTED:test-secret]");
    expect(parsed.failure?.firstLine).not.toContain("\n");
    expect(parsed.plans[0]?.title).toContain("[REDACTED:");
    expect(parsed.nextSteps[0]).toContain("[REDACTED:");
  });

  it("validates 32-byte Curve25519 base64 public keys and rejects malformed ones", () => {
    const validKey = Buffer.alloc(32, 7).toString("base64");
    expect(validateSealedKeyPair(" 123 ", ` ${validKey} `)).toEqual({
      keyId: "123",
      publicKey: validKey,
    });

    expect(() => validateSealedKeyPair("", validKey)).toThrow(/Both key ID and base64 public key/);
    expect(() => validateSealedKeyPair("123", "not*valid!base64")).toThrow(/not valid base64/);
    expect(() => validateSealedKeyPair("123", Buffer.alloc(16, 1).toString("base64"))).toThrow(
      /32 bytes/,
    );
  });

  it("extracts the first non-empty redacted line", () => {
    const redactor = new Redactor();
    const token = fakeSecret("github-token");
    expect(firstLineOf(`\n\n  error with ${token}\nsecond line`, redactor)).toBe(
      "error with [REDACTED:github-token]",
    );
  });

  it("keeps sealed ciphertext untouched during redaction", () => {
    const redactor = new Redactor();
    const ciphertext = Buffer.from("0123456789abcdef").toString("base64");
    const out = redactRunReport(
      sampleReport({
        secrets: [
          {
            name: "OPSCREW_RECOVERY_KEY",
            keyId: "99",
            encryptedValue: ciphertext,
            place: { kind: "repo" },
          },
        ],
      }),
      redactor,
    );
    expect(out.secrets[0]?.encryptedValue).toBe(ciphertext);
  });

  it("treats OPSCREW_RECOVERY_KEY as a secret env var and redacts age secret keys automatically", () => {
    expect(isSecretEnvName("OPSCREW_RECOVERY_KEY")).toBe(true);
    expect(isSecretEnvName("opscrew_recovery_key")).toBe(true);
    const redactor = new Redactor();
    const fakeAge = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";
    expect(redactor.redact(`key=${fakeAge}`)).toBe("key=[REDACTED:age-secret-key]");
  });

  it("counts only valid CostEntry lines in countValidCostEntriesSync (ignoring corrupt lines)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "opscrew-cost-count-"));
    dirs.push(dir);
    const file = path.join(dir, "costs.jsonl");
    await writeFile(
      file,
      [
        JSON.stringify({ at: "2026-11-27T08:00:00Z", phase: "analyze", costUsd: 0.01 }),
        "{truncated-corrupt-json",
        JSON.stringify({ wrong: true }),
        JSON.stringify({ at: "2026-11-27T08:01:00Z", phase: "adapt", costUsd: 0.02 }),
      ].join("\n"),
    );
    expect(countValidCostEntriesSync(file)).toBe(2);
  });
  it("keeps the plans that follow, with their secrets masked", () => {
    const name = fakeSecret("generic-password", "report-more-plans");
    const redactor = new Redactor();
    redactor.addLiteral(name, "SERVER_NAME");
    const morePlans = [
      { plan: `the host plan for ${name}`, certain: true },
      { plan: "the records' plan", certain: false, when: `if ${name}'s address changes` },
    ];
    const report = RunReportSchema.parse(sampleReport({ morePlans }));
    expect(report.morePlans).toEqual(morePlans);
    expect(redactRunReport(report, redactor).morePlans).toEqual([
      { plan: "the host plan for [REDACTED:SERVER_NAME]", certain: true },
      {
        plan: "the records' plan",
        certain: false,
        when: "if [REDACTED:SERVER_NAME]'s address changes",
      },
    ]);
  });
  describe("feature 095's fields", () => {
    const key = `ssh-ed25519 ${Buffer.alloc(32, 7).toString("base64").replace(/=+$/, "")}`;
    const joinRequest = {
      schemaVersion: 1 as const,
      kind: "opscrew-join-request" as const,
      app: "second-game",
      environment: "prod",
      repository: "octo-org/second-game",
      publicKey: key,
      first: { environment: "prod", name: "first-game" },
    };

    it("takes a sealed secret for another repository of the user's", () => {
      const place = { kind: "repository" as const, repository: "octo-org/second-game" };
      const report = sampleReport({
        secrets: [
          {
            name: "OPSCREW_SHARED_SERVER",
            keyId: "key-456",
            encryptedValue: Buffer.from("sealed-facts").toString("base64"),
            place,
          },
        ],
      });
      expect(RunReportSchema.parse(report).secrets[0]?.place).toEqual(place);
    });

    it.each([
      "second-game",
      "octo-org/second-game/extra",
      "octo org/second-game",
      "/second-game",
      "octo-org/",
      // Only GitHub gives a key to seal to.
      "https://gitlab.com/octo-org/second-game",
    ])("refuses the repository place %s, which is not owner/repo", (repository) => {
      const report = sampleReport({
        secrets: [
          {
            name: "OPSCREW_SHARED_SERVER",
            keyId: "key-456",
            encryptedValue: Buffer.from("sealed-facts").toString("base64"),
            place: { kind: "repository", repository },
          },
        ],
      });
      expect(RunReportSchema.safeParse(report).success).toBe(false);
    });

    it("takes a join request, with or without the first app's key", () => {
      expect(RunReportSchema.parse(sampleReport({ joinRequest })).joinRequest).toEqual(joinRequest);
      const keyed = { ...joinRequest, first: { ...joinRequest.first, app: "game" } };
      expect(RunReportSchema.parse(sampleReport({ joinRequest: keyed })).joinRequest).toEqual(
        keyed,
      );
    });

    it.each([
      "https://gitlab.com/octo-org/games/second-game",
      "https://codeberg.org/octo-org/second-game",
      "https://git.example.com:8443/Octo-Org/second_game.v2",
      "https://dev.azure.com/octo-org/web/second-game",
      "https://dev.azure.com/octo-org/My%20Project/My%20Repo",
    ])("takes a join request from %s", (repository) => {
      const request = { ...joinRequest, repository };
      const report = RunReportSchema.parse(sampleReport({ joinRequest: request }));
      expect(report.joinRequest).toEqual(request);
      expect(redactRunReport(report, new Redactor()).joinRequest).toEqual(request);
    });

    const token = fakeSecret("gitlab-token");
    it.each([
      ["a user and a password", `https://oauth2:${token}@gitlab.com/octo-org/second-game`],
      ["a user", `https://${token}@gitlab.com/octo-org/second-game`],
      ["a query", `https://gitlab.com/octo-org/second-game?private_token=${token}`],
      ["a fragment", `https://gitlab.com/octo-org/second-game#${token}`],
      ["no path", "https://gitlab.com/"],
      ["one name for a path", "https://gitlab.com/second-game"],
      ["a path that leaves its folder", "https://gitlab.com/octo-org/.."],
      ["http", "http://gitlab.com/octo-org/second-game"],
      ["shell characters", "https://gitlab.com/octo-org/$(id)"],
      ["a line break at its end", "https://gitlab.com/octo-org/second-game\n"],
      ["a space", "https://dev.azure.com/octo-org/My Project/second-game"],
      ["an escaped slash", "https://dev.azure.com/octo-org/web%2Fsecond-game/x"],
      ["GitHub's address, escaped", "https://github.com/octo-org/second%20game"],
      ["GitHub's address, not owner/repo", "https://github.com/octo-org/second-game"],
      ["GitHub's address with a port", "https://github.com:443/octo-org/second-game"],
    ])("refuses a join request's repository with %s, and never repeats it", (_name, repository) => {
      const report = sampleReport({ joinRequest: { ...joinRequest, repository } });
      const parsed = RunReportSchema.safeParse(report);
      expect(parsed.success).toBe(false);
      const said = JSON.stringify(parsed.error?.issues);
      expect(said).toContain("must be owner/repo on GitHub, or the https:// address");
      expect(said).not.toContain(token);
      expect(said).not.toContain(repository);
    });

    it.each([
      ["a key with a comment", { publicKey: `${key} opscrew-deploy` }],
      ["a key with options", { publicKey: `command="sh" ${key}` }],
      ["an RSA key", { publicKey: key.replace("ssh-ed25519", "ssh-rsa") }],
      ["a repository that is not owner/repo", { repository: "second-game" }],
      ["another schema version", { schemaVersion: 2 }],
      ["another kind", { kind: "opscrew-shared-server" }],
      ["an unknown field", { address: "192.0.2.10" }],
    ])("refuses a join request with %s", (_name, change) => {
      const report = sampleReport({ joinRequest: { ...joinRequest, ...change } as never });
      expect(RunReportSchema.safeParse(report).success).toBe(false);
    });

    it("redacts the join request's names and leaves its public key whole", () => {
      const secret = fakeSecret("anthropic-key");
      const redactor = new Redactor();
      redactor.addLiteral(secret, "test-secret");
      const leaking = {
        ...joinRequest,
        environment: `prod ${secret}`,
        first: { app: `game ${secret}`, environment: `prod ${secret}`, name: `first ${secret}` },
      };
      const redacted = redactRunReport(sampleReport({ joinRequest: leaking }), redactor);
      expect(JSON.stringify(redacted.joinRequest)).not.toContain(secret);
      expect(redacted.joinRequest?.publicKey).toBe(key);
      expect(redacted.joinRequest?.first.app).toBeDefined();
    });

    it("keeps the mail test's answer through the redaction and the schema", () => {
      for (const mailTest of [
        { stage: "auth", ok: false, code: 535 },
        { stage: "dns", ok: false },
      ] as const) {
        const redacted = redactRunReport(sampleReport({ mailTest }), new Redactor());
        expect(RunReportSchema.parse(redacted).mailTest).toEqual(mailTest);
      }
    });

    it.each([
      ["a stage it doesn't know", { stage: "queued" }],
      ["a code that isn't a mail server's", { code: 42 }],
      ["the mail server's text as its code", { code: "535 rejected" }],
    ])("refuses a mail test with %s", (_what, change) => {
      const mailTest = { stage: "auth", ok: false, ...change } as never;
      expect(RunReportSchema.safeParse(sampleReport({ mailTest })).success).toBe(false);
    });

    it("leaves a report without the new fields as it was", () => {
      const report = sampleReport();
      expect(RunReportSchema.parse(report)).toEqual(report);
      expect("joinRequest" in redactRunReport(report, new Redactor())).toBe(false);
    });
  });
});
