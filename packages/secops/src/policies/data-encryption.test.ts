// biome-ignore-all lint/suspicious/noTemplateCurlyInString: GitHub Actions workflow expressions use ${{ ... }}.
/**
 * Feature 081 (T8118): unit tests for `secops/src/policies/data-encryption.ts` — passing & failing
 * cases for every blocking rule in Plan design 13 and the non-blocking off-site header advisory.
 */
import { describe, expect, it } from "vitest";
import { evaluateDataEncryptionPolicies } from "./data-encryption";
import { blockingPolicyFailures } from "./plan";

const FAKE_KEY_BYTES = Buffer.from(
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "hex",
);
const FAKE_KEY_B64 = FAKE_KEY_BYTES.toString("base64");
const FAKE_KEY_HEX = FAKE_KEY_BYTES.toString("hex");

const BASE_PLAN = {
  app: { name: "shop", env: [] },
  deploy: {},
  dataEncryption: { backing: "file" as const, sizeGb: 20 },
};

const VALID_WORKFLOW = [
  "jobs:",
  "  deploy:",
  "    steps:",
  "      - id: unlock",
  "        env:",
  "          KEY: ${{ secrets.OPSCREW_DATA_KEY }}",
  "        run: |",
  `          printf '%s\\n' "$KEY" | ssh deploy@host "sudo -n /usr/local/sbin/opscrew-unlock shop deploy"`,
].join("\n");

const VALID_SCRIPT = [
  "#!/bin/sh",
  "set -eu",
  "if [ -f /run/opscrew/unlocked/shop ]; then cat >/dev/null; exit 0; fi",
  "cryptsetup open --type luks2 --key-file=- /dev/loop0 opscrew-shop",
].join("\n");

describe("secops/policies/data-encryption (081, T8118)", () => {
  it("passes all blocking rules for clean encrypted artefacts and emits non-blocking off-site advisory", () => {
    const results = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      dataKey: FAKE_KEY_B64,
      renderedFiles: {
        ".github/workflows/opscrew-deploy.yml": VALID_WORKFLOW,
        "opscrew/runtime/compose.yaml": "services:\n  web:\n    image: app:1\n",
      },
      hostPlans: {
        "data-crypt": '{"steps":[{"id":"data-crypt","params":{"keyId":"abcd1234ef56"}}]}',
      },
      infraPlanJson: '{"planned_values":{}}',
      auditEntries: ['{"action":"host apply","target":"abcd1234"}'],
      scripts: { "opscrew-unlock": VALID_SCRIPT },
    });

    expect(blockingPolicyFailures(results)).toEqual([]);
    const advisory = results.find((r) => r.policyId === "data-encryption-offsite-header-backup");
    expect(advisory).toMatchObject({ severity: "low", passed: false });
  });

  it("blocks when the data key appears as base64, hex, or raw bytes in any artefact and never prints the key", () => {
    // 1. Base64 in rendered Compose file
    const b64Leak = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      dataKey: FAKE_KEY_B64,
      renderedFiles: { "opscrew/runtime/compose.yaml": `KEY=${FAKE_KEY_B64}` },
    });
    const b64Fail = blockingPolicyFailures(b64Leak);
    expect(b64Fail).toHaveLength(1);
    expect(b64Fail[0]?.message).toContain("opscrew/runtime/compose.yaml");
    expect(b64Fail[0]?.message).not.toContain(FAKE_KEY_B64);

    // 2. Hex in host plan JSON & audit log
    const hexLeak = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      dataKey: FAKE_KEY_B64,
      hostPlans: { "step-1": `{"secret":"${FAKE_KEY_HEX.toUpperCase()}"}` },
      auditEntries: [`entry ${FAKE_KEY_HEX}`],
    });
    const hexFail = blockingPolicyFailures(hexLeak);
    expect(hexFail).toHaveLength(1);
    expect(hexFail[0]?.message).toContain("host plan (step-1)");
    expect(hexFail[0]?.message).toContain("audit log");
    expect(hexFail[0]?.message).not.toContain(FAKE_KEY_HEX);

    // 3. Raw bytes in infra plan JSON
    const rawKeyBytes = Buffer.from("0123456789ABCDEFGHIJKLMNOPQRSTUV", "utf8");
    const rawKeyB64 = rawKeyBytes.toString("base64");
    const rawLeak = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      dataKey: rawKeyB64,
      infraPlanJson: `{"user_data":"${rawKeyBytes.toString("utf8")}"}`,
    });
    const rawFail = blockingPolicyFailures(rawLeak);
    expect(rawFail).toHaveLength(1);
    expect(rawFail[0]?.message).toContain("infrastructure plan JSON");
    expect(rawFail[0]?.message).not.toContain(rawKeyBytes.toString("utf8"));
  });

  it("blocks workflows referencing OPSCREW_DATA_KEY outside unlock env: or using echo / GITHUB_ENV", () => {
    const inRun = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      renderedFiles: {
        ".github/workflows/opscrew-deploy.yml":
          "jobs:\n  deploy:\n    steps:\n      - run: echo ${{ secrets.OPSCREW_DATA_KEY }}\n",
      },
    });
    expect(blockingPolicyFailures(inRun)).toEqual([
      expect.objectContaining({ policyId: "data-encryption-workflow-secret-usage" }),
    ]);

    const toGithubEnv = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      renderedFiles: {
        ".github/workflows/opscrew-deploy.yml": [
          "jobs:",
          "  deploy:",
          "    steps:",
          "      - id: unlock",
          "        env:",
          "          KEY: ${{ secrets.OPSCREW_DATA_KEY }}",
          "        run: |",
          '          echo "KEY=$KEY" >> "$GITHUB_ENV"',
        ].join("\n"),
      },
    });
    expect(blockingPolicyFailures(toGithubEnv)).toEqual([
      expect.objectContaining({ policyId: "data-encryption-workflow-secret-usage" }),
    ]);

    // Design 8 corrected: server's own runner pipes directly to sudo -n /usr/local/sbin/opscrew-unlock without SSH.
    const inPlaceRunner = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      renderedFiles: {
        ".github/workflows/opscrew-deploy.yml": [
          "jobs:",
          "  deploy:",
          "    steps:",
          "      - id: unlock",
          "        env:",
          "          KEY: ${{ secrets.OPSCREW_DATA_KEY }}",
          "        run: |",
          "          printf '%s\\n' \"$KEY\" | sudo -n /usr/local/sbin/opscrew-unlock shop deploy",
        ].join("\n"),
      },
    });
    expect(blockingPolicyFailures(inPlaceRunner)).toEqual([]);
  });

  it("blocks scripts containing set -x, --key-file=<path>, or redirecting stdin to a file", () => {
    const xtrace = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      scripts: { "opscrew-unlock": "#!/bin/sh\nset -eux\n" },
    });
    expect(blockingPolicyFailures(xtrace)[0]?.message).toContain("set -x");

    const keyFile = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      scripts: { "data-crypt": "cryptsetup open --key-file=/tmp/k /dev/loop0 m" },
    });
    expect(blockingPolicyFailures(keyFile)[0]?.message).toContain("--key-file=");

    const stdinFile = evaluateDataEncryptionPolicies({
      plan: BASE_PLAN,
      scripts: { "opscrew-unlock": "cat >/tmp/leaked.key" },
    });
    expect(blockingPolicyFailures(stdinFile)[0]?.message).toContain("/tmp/leaked.key");
  });

  it("blocks OPSCREW_DATA_KEY in app.env and discard on dataEncryption", () => {
    const reserved = evaluateDataEncryptionPolicies({
      plan: {
        ...BASE_PLAN,
        app: { name: "shop", env: [{ name: "OPSCREW_DATA_KEY", secret: true, source: "user" }] },
      },
    });
    expect(blockingPolicyFailures(reserved)).toEqual([
      expect.objectContaining({ policyId: "data-encryption-reserved-and-options" }),
    ]);

    const discard = evaluateDataEncryptionPolicies({
      plan: {
        ...BASE_PLAN,
        dataEncryption: { backing: "file" as const, sizeGb: 20, discard: true },
      },
    });
    expect(blockingPolicyFailures(discard)).toEqual([
      expect.objectContaining({ policyId: "data-encryption-reserved-and-options" }),
    ]);
  });
});
