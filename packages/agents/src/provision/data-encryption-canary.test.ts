/**
 * Feature 081 (T8118, SC-8101): end-to-end secret-canary test for encryption at rest.
 *
 * Drives a deterministic fake 32-byte key (and a second rotated key) through:
 *   1. Design (`designDataEncryption`),
 *   2. Provision (`provisionDataEncryption` — `data-crypt`, `unlock-key`, GitHub secrets, header backup),
 *   3. Deploy & runtime rendering (`renderRuntimeFiles`, `renderUnlockScript`, `renderHeaderScript`),
 *   4. Unlock (fake `opscrew-unlock` invocation with key on stdin),
 *   5. Rotation (`rotateDataKey` — `luksAddKey` via fd 3/4, save SOPS + GitHub, `luksKillSlot`),
 *   6. Read-only inspection (`cryptInspectScript` + `parseCryptFacts`),
 *   7. Deterministic SecOps policies (`evaluateDataEncryptionPolicies`).
 *
 * Searches EVERY produced output (plans, approval details, reporter messages, rendered files,
 * audit log, fake shell commands/argv, header backups) and verifies the key appears ONLY on the
 * fake `cryptsetup` / `opscrew-unlock` standard input and in the fake SOPS and GitHub stores.
 */
import { readFile } from "node:fs/promises";
import {
  type ApplyResult,
  CRYPT_HEADER_BEGIN,
  CRYPT_HEADER_END,
  cryptInspectScript,
  type HostPlan,
  parseCryptFacts,
  renderHeaderScript,
  renderUnlockScript,
  UNLOCK_SCRIPT,
} from "@opscrew/connector-ssh-host";
import type {
  ApprovalHandler,
  ApprovalRequest,
  CommandResult,
  RemoteExec,
} from "@opscrew/contracts";
import { renderRuntimeFiles } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { blockingPolicyFailures, evaluateDataEncryptionPolicies } from "@opscrew/secops";
import { describe, expect, it } from "vitest";
import { designDataEncryption } from "../design/data-encryption";
import { rotateDataKey } from "../rotate/data-key";
import { createTestPhaseDeps, testPlan } from "../testing";
import { DATA_KEY_SECRET_NAME, provisionDataEncryption, readDataKey } from "./data-encryption";

const CANARY_KEY1_BYTES = Buffer.from(
  "313233343536373839304142434445464748494a4b4c4d4e4f50515253545556",
  "hex",
);
const CANARY_KEY2_BYTES = Buffer.from(
  "6162636465666768696a6b6c6d6e6f707172737475767778797a303132333435",
  "hex",
);

const KEY1_B64 = CANARY_KEY1_BYTES.toString("base64");
const KEY1_HEX = CANARY_KEY1_BYTES.toString("hex");
const KEY1_RAW = CANARY_KEY1_BYTES.toString("utf8");

const KEY2_B64 = CANARY_KEY2_BYTES.toString("base64");
const KEY2_HEX = CANARY_KEY2_BYTES.toString("hex");
const KEY2_RAW = CANARY_KEY2_BYTES.toString("utf8");

const CANARY_NEEDLES = [
  KEY1_B64,
  KEY1_HEX,
  KEY1_HEX.toUpperCase(),
  KEY1_RAW,
  KEY2_B64,
  KEY2_HEX,
  KEY2_HEX.toUpperCase(),
  KEY2_RAW,
];

function assertNoCanaryLeak(label: string, text: string): void {
  for (const needle of CANARY_NEEDLES) {
    expect(text, `Canary key leaked in ${label}`).not.toContain(needle);
  }
}

describe("data-encryption secret canary (081, T8118, SC-8101)", () => {
  it("keeps the key strictly on cryptsetup/unlock stdin and in SOPS + GitHub stores across the full lifecycle", async () => {
    const approvalRequests: ApprovalRequest[] = [];
    const approvalHandler: ApprovalHandler = {
      request: async (request) => {
        approvalRequests.push(request);
        return {
          approved: true,
          approver: "user",
          decidedAt: "2026-12-13T00:00:00.000Z",
          ...(request.confirmPhrase === undefined ? {} : { confirmation: request.confirmPhrase }),
        };
      },
    };
    const deps = await createTestPhaseDeps({ approvalHandler });

    // 1. Design
    const basePlan = testPlan();
    const designed = designDataEncryption({
      provider: basePlan.target.provider,
      userScale: "<1k",
      services: basePlan.services,
    });
    expect(designed.dataEncryption).toBeDefined();
    const plan: DeployPlan = {
      ...basePlan,
      dataEncryption: { backing: "file", sizeGb: 20 },
    };

    // Track every command, stdin, host plan JSON, and GitHub secret.
    const seenCommands: string[] = [];
    const seenStdins: Array<{ command: string; input: string }> = [];
    const hostPlansJson: Record<string, string> = {};
    const ghEnvs = new Map<string, Map<string, string>>();
    const luksSlots = new Map<number, string>();
    const headerB64 = Buffer.from("CANARY-LUKS2-HEADER").toString("base64");

    const envView = (name: string) => ({
      name,
      waitTimer: 0,
      preventSelfReview: false,
      reviewers: [],
      branchPolicy: { protectedBranches: false, customBranchPolicies: false },
      canAdminsBypass: true,
    });
    const fakeGitHub = {
      getEnvironment: async (_o: string, _r: string, name: string) =>
        ghEnvs.has(name) ? envView(name) : undefined,
      putEnvironment: async (_o: string, _r: string, name: string) => {
        if (!ghEnvs.has(name)) ghEnvs.set(name, new Map());
        return envView(name);
      },
      setEnvironmentSecret: async (
        _o: string,
        _r: string,
        envName: string,
        secretName: string,
        value: string,
      ) => {
        const m = ghEnvs.get(envName) ?? new Map<string, string>();
        m.set(secretName, value);
        ghEnvs.set(envName, m);
      },
      deleteEnvironmentSecret: async (
        _o: string,
        _r: string,
        envName: string,
        secretName: string,
      ) => {
        ghEnvs.get(envName)?.delete(secretName);
      },
    };

    const remote: RemoteExec = {
      host: "203.0.113.10",
      run: async (command, opts): Promise<CommandResult> => {
        seenCommands.push(command);
        if (opts?.input !== undefined) {
          seenStdins.push({ command, input: opts.input });
        }
        const lines = (opts?.input ?? "")
          .replace(/\r\n/g, "\n")
          .split("\n")
          .filter((l) => l.length > 0);

        if (command.includes("sudo-password")) {
          return { exitCode: 0, stdout: "root\n", stderr: "" };
        }
        if (command.includes("data-crypt.rotate.test")) {
          const k = lines[0] ?? "";
          let matched: number | undefined;
          for (const [slot, val] of luksSlots) {
            if (val === k) matched = slot;
          }
          const slots = [...luksSlots.keys()].sort((a, b) => a - b);
          return {
            exitCode: 0,
            stdout: `slots=${slots.join(",")}\nopens=${matched === undefined ? "no" : "yes"}\nmatched_slot=${matched ?? ""}\n`,
            stderr: "",
          };
        }
        if (command.includes("data-crypt.rotate.add")) {
          const oldK = lines[0] ?? "";
          const newK = lines[1] ?? "";
          let oldSlot: number | undefined;
          for (const [slot, val] of luksSlots) {
            if (val === oldK) oldSlot = slot;
          }
          if (oldSlot === undefined) return { exitCode: 2, stdout: "", stderr: "bad old key" };
          luksSlots.set(1, newK);
          return { exitCode: 0, stdout: "slots=0,1\nold_slot=0\nnew_slot=1\n", stderr: "" };
        }
        if (command.includes("data-crypt.rotate.kill")) {
          const surviving = lines[0] ?? "";
          if (luksSlots.get(1) !== surviving) return { exitCode: 2, stdout: "", stderr: "bad key" };
          luksSlots.delete(0);
          return {
            exitCode: 0,
            stdout: `${CRYPT_HEADER_BEGIN}\n${headerB64}\n${CRYPT_HEADER_END}\nkilled_slot=0\n`,
            stderr: "",
          };
        }
        if (command.includes(UNLOCK_SCRIPT)) {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (luksSlots.size === 0) {
          return {
            exitCode: 0,
            stdout: "backing=file\nbackingPresent=no\nmounted=no\n",
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout:
            "backing=file\nbackingPresent=yes\nmounted=yes\nmarker=opscrew-crypt 1 shop\nunlocked=2026-12-13T00:00:00Z user\nlog=2026-12-13T00:00:00Z user unlocked\n",
          stderr: "",
        };
      },
    };

    const apply = async (
      _r: RemoteExec,
      hostPlan: HostPlan,
      opts?: { secrets?: { cryptDataKey?: string } },
    ): Promise<ApplyResult> => {
      const label = hostPlan.steps.map((s) => s.id).join("+");
      hostPlansJson[label] = JSON.stringify(hostPlan);
      if (opts?.secrets?.cryptDataKey) {
        seenStdins.push({ command: `applyHostPlan:${label}`, input: opts.secrets.cryptDataKey });
        luksSlots.set(0, opts.secrets.cryptDataKey);
      }
      return {
        applied: hostPlan.steps.filter((s) => s.state === "change").map((s) => s.id),
        skipped: [],
        ...(opts?.secrets?.cryptDataKey ? { cryptHeaderBackup: headerB64 } : {}),
      };
    };

    // 2. Provision
    const prov = await provisionDataEncryption(deps, {
      plan,
      remote,
      apply,
      repository: "acme/shop",
      serverKind: "created",
      github: { owner: "acme", repo: "shop", api: fakeGitHub },
      command: "opscrew provision",
      phase: "provision",
      randomBytes: () => CANARY_KEY1_BYTES,
      recipients: ["age1canaryrecipient"],
      encryptHeader: async (pt) => `AGE-ENCRYPTED:${pt.length}`,
    });

    // 3. Deploy & runtime rendering
    const rendered = renderRuntimeFiles(plan);
    const renderedMap: Record<string, string> = {};
    for (const file of rendered) {
      renderedMap[file.path] = file.content;
    }

    // 4. Unlock (stdin only)
    await remote.run(`sudo -n ${UNLOCK_SCRIPT} ${plan.app.name} user`, {
      input: `${KEY1_B64}\n`,
    });

    // 5. Rotation (KEY1 -> KEY2)
    const rotated = await rotateDataKey(deps, plan, {
      github: { owner: "acme", repo: "shop", api: fakeGitHub },
      shell: remote,
      randomBytes: () => CANARY_KEY2_BYTES,
      recipients: ["age1canaryrecipient"],
      encryptHeader: async (pt) => `AGE-ENCRYPTED:${pt.length}`,
    });

    // 6. Status / inspect
    const inspectOut = await remote.run(cryptInspectScript(plan.app.name));
    const facts = parseCryptFacts(inspectOut.stdout);
    expect(facts.mounted).toBe(true);

    // Confirm authorized stores hold the rotated key (KEY2), and stdin carried KEY1 & KEY2.
    expect((await readDataKey(deps))?.key).toBe(KEY2_B64);
    expect(ghEnvs.get("production")?.get(DATA_KEY_SECRET_NAME)).toBe(KEY2_B64);
    expect(seenStdins.some((s) => s.input.includes(KEY1_B64))).toBe(true);
    expect(seenStdins.some((s) => s.input.includes(KEY2_B64))).toBe(true);

    // 7. Exhaustive canary scan across EVERY non-store output!
    assertNoCanaryLeak("designed plan", JSON.stringify(designed));
    assertNoCanaryLeak("deploy plan", JSON.stringify(plan));
    assertNoCanaryLeak("inspect facts", JSON.stringify(facts));
    for (const [label, json] of Object.entries(hostPlansJson)) {
      assertNoCanaryLeak(`host plan ${label}`, json);
    }
    for (const [path, content] of Object.entries(renderedMap)) {
      assertNoCanaryLeak(`rendered file ${path}`, content);
    }
    for (const req of approvalRequests) {
      assertNoCanaryLeak(`approval ${req.title}`, `${req.title}\n${req.details}`);
    }
    for (const [idx, cmd] of seenCommands.entries()) {
      assertNoCanaryLeak(`remote command #${idx}`, cmd);
    }
    const auditEntries = deps.audit.entries.map((e) => JSON.stringify(e));
    const auditLog = auditEntries.join("\n");
    assertNoCanaryLeak("audit log", auditLog);
    assertNoCanaryLeak("reporter output", deps.reporter.text());
    if (prov.headerBackupPath) {
      assertNoCanaryLeak("provision header backup", await readFile(prov.headerBackupPath, "utf8"));
    }
    if (rotated.headerBackupPath) {
      assertNoCanaryLeak("rotated header backup", await readFile(rotated.headerBackupPath, "utf8"));
    }

    // 8. Run SecOps blocking policies over all produced artefacts for BOTH keys!
    const scripts = {
      "opscrew-unlock": renderUnlockScript(),
      "opscrew-crypt-header": renderHeaderScript(),
    };
    for (const dataKey of [KEY1_B64, KEY2_B64]) {
      const results = evaluateDataEncryptionPolicies({
        plan,
        dataKey,
        renderedFiles: renderedMap,
        hostPlans: hostPlansJson,
        auditEntries,
        scripts,
      });
      expect(blockingPolicyFailures(results)).toEqual([]);
    }
  });
});
