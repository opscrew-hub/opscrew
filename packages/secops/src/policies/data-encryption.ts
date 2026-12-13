/**
 * Deterministic SecOps policies for encryption at rest (feature 081, T8118; Plan design 13,
 * FR-8128, SC-8101, ADR 0044 D2).
 *
 * Blocking policies (`severity: "critical"`):
 * 1. `data-encryption-key-not-in-artefacts`: the in-memory data key (base64, decoded hex, or raw
 *    bytes) must never appear in host plans, rendered files (Compose, Caddyfile, nginx, workflows,
 *    cloud-init), infrastructure plans/state, or audit entries; reports ONLY the offending
 *    artefact name, NEVER the key value.
 * 2. `data-encryption-workflow-secret-usage`: rendered workflows may reference the data key secret
 *    ONLY inside `env:` of an unlock step (`id: unlock` or `unlock-<env>` job), and its `run:`
 *    must pipe via `printf '%s\n' "$KEY" |` into `ssh` (never `GITHUB_ENV`, `GITHUB_OUTPUT`,
 *    `with:`, `echo`, artifacts, or caches).
 * 3. `data-encryption-scripts-safe`: rendered encryption scripts must not contain `set -x`,
 *    `--key-file=` other than `-`, or stdin redirection into a file.
 * 4. `data-encryption-reserved-and-options`: refuses `OPSCREW_DATA_KEY` / `OPSCREW_UNLOCK_SSH_KEY`
 *    in `app.env` and refuses `discard` on `dataEncryption` (defense-in-depth when bypassing schema).
 *
 * Non-blocking advisory (`severity: "low"`):
 * 5. `data-encryption-offsite-header-backup`: warns when an encrypted environment has no off-site
 *    snapshot copies configured (the LUKS2 header backup exists off-server only locally).
 */
import type { PolicyResult, Severity } from "@opscrew/contracts";
import { DATA_KEY_ENV_VAR, type DeployPlan, snapshotOffsiteOf } from "@opscrew/plan-schema";

const RESERVED_CRYPT_VARS = new Set<string>([DATA_KEY_ENV_VAR, "OPSCREW_UNLOCK_SSH_KEY"]);

function policy(
  policyId: string,
  title: string,
  severity: Severity,
  passed: boolean,
  message: string,
  resource = "dataEncryption",
): PolicyResult {
  return { policyId, title, severity, passed, message, resource };
}

/** Input artefacts inspected by {@link evaluateDataEncryptionPolicies}. */
export interface DataEncryptionPolicyInput {
  /** Deploy plan (may be raw/unvalidated so defense-in-depth checks still catch bad fields). */
  plan: {
    app?: { env?: readonly ({ name: string } & Record<string, unknown>)[] } & Record<
      string,
      unknown
    >;
    deploy?: Partial<DeployPlan["deploy"]>;
    snapshots?: DeployPlan["snapshots"];
    dataEncryption?: Record<string, unknown> | undefined;
  } & Record<string, unknown>;
  /**
   * The environment's base64 LUKS2 data key held only in memory by the caller.
   * Never persisted, logged, or echoed in any PolicyResult message.
   */
  dataKey?: string | undefined;
  /** Rendered files keyed by path (Compose, Caddyfile, nginx, workflows, cloud-init, scripts). */
  renderedFiles?: Readonly<Record<string, string>> | undefined;
  /** Host plan JSON string(s), keyed by label/hash. */
  hostPlans?: Readonly<Record<string, string>> | undefined;
  /** Infrastructure plan JSON string (e.g. `tofu show -json`). */
  infraPlanJson?: string | undefined;
  /** Infrastructure state JSON string. */
  infraStateJson?: string | undefined;
  /** Audit entries serialized as JSON or plain lines. */
  auditEntries?: readonly string[] | undefined;
  /** Rendered encryption scripts keyed by name/path (`opscrew-unlock`, `data-crypt`, etc.). */
  scripts?: Readonly<Record<string, string>> | undefined;
}

/** Checks whether `content` contains `base64Key` as base64, decoded hex (any case), or raw bytes. */
function containsDataKey(content: string, base64Key: string): boolean {
  const trimmed = base64Key.trim();
  if (trimmed === "") return false;
  if (content.includes(trimmed)) return true;
  const rawBytes = Buffer.from(trimmed, "base64");
  if (rawBytes.length >= 16) {
    const hexLower = rawBytes.toString("hex");
    if (content.toLowerCase().includes(hexLower)) return true;
    const rawUtf8 = Buffer.from(content, "utf8");
    if (rawUtf8.includes(rawBytes)) return true;
    const rawLatin1 = Buffer.from(content, "latin1");
    if (rawLatin1.includes(rawBytes)) return true;
  }
  return false;
}

/**
 * Checks one rendered GitHub Actions workflow YAML for unsafe `OPSCREW_DATA_KEY` secret references:
 * - Secret reference `secrets.<*OPSCREW_DATA_KEY>` may appear ONLY inside an `env:` block of an
 *   unlock step or unlock job (never in `run:`, `with:`, `GITHUB_ENV`, `GITHUB_OUTPUT`, artifacts,
 *   or caches).
 * - Whenever a step sets `KEY: ${{ secrets.*OPSCREW_DATA_KEY }}`, its `run:` block must pipe via
 *   `printf '%s\n' "$KEY" |` into `ssh` (never `echo`, never writing `$KEY` to a file/env).
 */
function workflowDataKeyViolations(path: string, yaml: string): string[] {
  const violations: string[] = [];
  const secretRefRe = /secrets\.[A-Z0-9_]*OPSCREW_DATA_KEY\b/g;
  if (!secretRefRe.test(yaml)) return violations;

  const lines = yaml.split(/\r?\n/);
  let currentKeyVar: string | undefined;
  let inEnv = false;
  let envIndent = -1;
  let inRun = false;
  let runIndent = -1;
  let sawValidPipeForVar = false;

  const flushRun = () => {
    if (currentKeyVar !== undefined && inRun && !sawValidPipeForVar) {
      violations.push(
        `${path}: unlock step referencing ${currentKeyVar} must pipe it with \`printf '%s\\n' "$${currentKeyVar}" |\` into ssh or \`sudo -n /usr/local/sbin/opscrew-unlock\``,
      );
    }
    inRun = false;
    runIndent = -1;
    sawValidPipeForVar = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;

    if (inRun && indent <= runIndent) {
      flushRun();
    }
    if (inEnv && indent <= envIndent) {
      inEnv = false;
      envIndent = -1;
    }

    if (/^env\s*:\s*$/.test(trimmed)) {
      inEnv = true;
      envIndent = indent;
      continue;
    }

    if (/^-\s+/.test(trimmed)) {
      currentKeyVar = undefined;
    }

    if (line.includes("OPSCREW_DATA_KEY")) {
      const envAssign =
        /^([A-Z_][A-Z0-9_]*)\s*:\s*\$\{\{\s*secrets\.[A-Z0-9_]*OPSCREW_DATA_KEY\s*\}\}$/.exec(
          trimmed,
        );
      if (!inEnv || envAssign === null) {
        violations.push(
          `${path}:${i + 1}: OPSCREW_DATA_KEY secret reference is allowed only in an unlock step's env: mapping`,
        );
      } else {
        currentKeyVar = envAssign[1];
      }
      continue;
    }

    if (/^run\s*:/.test(trimmed)) {
      inRun = true;
      runIndent = indent;
      sawValidPipeForVar = false;
      const inlineRun = trimmed.slice(trimmed.indexOf(":") + 1).trim();
      if (
        currentKeyVar !== undefined &&
        inlineRun !== "" &&
        inlineRun !== "|" &&
        inlineRun !== ">"
      ) {
        if (
          inlineRun.includes(`printf '%s\\n' "$${currentKeyVar}" |`) &&
          (/\bssh\b/.test(inlineRun) ||
            /\bsudo\s+-n\s+\/usr\/local\/sbin\/opscrew-unlock\b/.test(inlineRun))
        ) {
          sawValidPipeForVar = true;
        }
        if (/GITHUB_ENV|GITHUB_OUTPUT|\becho\b/.test(inlineRun)) {
          violations.push(
            `${path}:${i + 1}: unlock step must not write the data key to echo, GITHUB_ENV, or GITHUB_OUTPUT`,
          );
        }
      }
      continue;
    }

    if (inRun && currentKeyVar !== undefined) {
      if (trimmed.includes(`$${currentKeyVar}`) || trimmed.includes(`\${${currentKeyVar}}`)) {
        if (/GITHUB_ENV|GITHUB_OUTPUT|\becho\b/.test(trimmed)) {
          violations.push(
            `${path}:${i + 1}: unlock step must not echo the data key or export it to GITHUB_ENV/GITHUB_OUTPUT`,
          );
        }
        if (
          trimmed.includes(`printf '%s\\n' "$${currentKeyVar}" |`) &&
          (/\bssh\b/.test(trimmed) ||
            /\bsudo\s+-n\s+\/usr\/local\/sbin\/opscrew-unlock\b/.test(trimmed))
        ) {
          sawValidPipeForVar = true;
        } else if (!trimmed.includes(`printf '%s\\n' "$${currentKeyVar}" |`)) {
          violations.push(
            `${path}:${i + 1}: unlock step uses $${currentKeyVar} outside \`printf '%s\\n' "$${currentKeyVar}" | ... ssh | sudo -n /usr/local/sbin/opscrew-unlock\``,
          );
        }
      }
    }
  }
  flushRun();
  return violations;
}

/** Checks one rendered encryption script for `set -x`, non-stdin `--key-file=`, or stdin-to-file redirects. */
function scriptSafetyViolations(name: string, script: string): string[] {
  const violations: string[] = [];
  const lines = script.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    // 1. xtrace (`set -x`, `set -eux`, `set -o xtrace`)
    if (/(?:^|[;&|]\s*)set\s+(?:-[a-zA-Z]*x[a-zA-Z]*|-o\s+xtrace)\b/.test(trimmed)) {
      violations.push(`${name}:${i + 1}: enables shell tracing (set -x)`);
    }
    // 2. `--key-file=` with anything other than `-`
    if (/--key-file=(?!-(?:\s|$|[;&|)"']))/.test(trimmed)) {
      violations.push(`${name}:${i + 1}: passes a file path to --key-file= instead of stdin (-)`);
    }
    // 3. Stdin redirected to a file (allow `cat >/dev/null` draining stdin when already unlocked)
    const catOut = /\bcat\s*>\s*([^\s;&|)"']+)/.exec(trimmed);
    if (catOut !== null && catOut[1] !== "/dev/null") {
      violations.push(`${name}:${i + 1}: redirects stdin to file ${catOut[1]}`);
    }
  }
  return violations;
}

/**
 * Evaluates all deterministic SecOps policies for encryption at rest (feature 081, design 13).
 */
export function evaluateDataEncryptionPolicies(input: DataEncryptionPolicyInput): PolicyResult[] {
  const results: PolicyResult[] = [];
  const rawCrypt = input.plan.dataEncryption as Record<string, unknown> | undefined;

  // 1. Reserved app variables & forbidden options (`discard`) — runs even if dataEncryption is off
  // when OPSCREW_DATA_KEY / OPSCREW_UNLOCK_SSH_KEY appears in app.env.
  const envEntries = Array.isArray(input.plan.app?.env) ? input.plan.app.env : [];
  const reservedFound = envEntries
    .map((entry) => entry?.name)
    .filter((name): name is string => typeof name === "string" && RESERVED_CRYPT_VARS.has(name));
  const hasDiscard =
    rawCrypt !== undefined &&
    rawCrypt !== null &&
    typeof rawCrypt === "object" &&
    "discard" in rawCrypt &&
    rawCrypt.discard !== undefined &&
    rawCrypt.discard !== false;

  if (rawCrypt !== undefined || reservedFound.length > 0) {
    results.push(
      policy(
        "data-encryption-reserved-and-options",
        "Reserved encryption variables and forbidden LUKS options",
        "critical",
        reservedFound.length === 0 && !hasDiscard,
        reservedFound.length > 0
          ? `app.env declares reserved encryption secret name(s): ${reservedFound.join(", ")}. Remove them from app.env.`
          : hasDiscard
            ? "dataEncryption must not enable discard/TRIM (discard leaks block usage patterns)."
            : "No reserved encryption variable names in app.env and no forbidden LUKS options.",
      ),
    );
  }

  // 2. Key leakage across every artefact (host plans, rendered files, IaC plan/state, audit)
  if (input.dataKey !== undefined && input.dataKey.trim() !== "") {
    const leakedIn: string[] = [];
    for (const [label, json] of Object.entries(input.hostPlans ?? {})) {
      if (containsDataKey(json, input.dataKey)) leakedIn.push(`host plan (${label})`);
    }
    for (const [path, text] of Object.entries(input.renderedFiles ?? {})) {
      if (containsDataKey(text, input.dataKey)) leakedIn.push(path);
    }
    for (const [name, text] of Object.entries(input.scripts ?? {})) {
      if (containsDataKey(text, input.dataKey)) leakedIn.push(`script (${name})`);
    }
    if (input.infraPlanJson !== undefined && containsDataKey(input.infraPlanJson, input.dataKey)) {
      leakedIn.push("infrastructure plan JSON");
    }
    if (
      input.infraStateJson !== undefined &&
      containsDataKey(input.infraStateJson, input.dataKey)
    ) {
      leakedIn.push("infrastructure state");
    }
    if (
      (input.auditEntries ?? []).some((entry) => containsDataKey(entry, input.dataKey as string))
    ) {
      leakedIn.push("audit log");
    }
    results.push(
      policy(
        "data-encryption-key-not-in-artefacts",
        "Data encryption key never appears in plans, rendered files, state, or audit logs",
        "critical",
        leakedIn.length === 0,
        leakedIn.length === 0
          ? "The data encryption key does not appear in any host plan, rendered file, infrastructure plan/state, or audit entry."
          : `The data encryption key appeared in: ${leakedIn.join(", ")}. Remove it immediately; the key must travel only on stdin to cryptsetup.`,
      ),
    );
  }

  // 3. Workflow secret placement & unlock step usage
  const workflowFiles = Object.entries(input.renderedFiles ?? {}).filter(([path]) =>
    /\.github\/workflows\/.*\.ya?ml$/i.test(path),
  );
  if (workflowFiles.length > 0 && rawCrypt !== undefined) {
    const violations = workflowFiles.flatMap(([path, yaml]) =>
      workflowDataKeyViolations(path, yaml),
    );
    results.push(
      policy(
        "data-encryption-workflow-secret-usage",
        "Workflows reference the data key secret only in unlock step env and pipe via printf",
        "critical",
        violations.length === 0,
        violations.length === 0
          ? "Every workflow references the data key secret only in unlock step env: and pipes it via printf to ssh."
          : `Unsafe workflow data-key usage: ${violations.join("; ")}.`,
      ),
    );
  }

  // 4. Rendered encryption scripts safety (`set -x`, `--key-file=`, stdin redirect)
  const scriptEntries = Object.entries(input.scripts ?? {});
  if (scriptEntries.length > 0) {
    const violations = scriptEntries.flatMap(([name, body]) => scriptSafetyViolations(name, body));
    results.push(
      policy(
        "data-encryption-scripts-safe",
        "Encryption scripts never trace commands, read key files from disk, or write stdin to disk",
        "critical",
        violations.length === 0,
        violations.length === 0
          ? "All encryption scripts pass static safety checks (no set -x, only --key-file=-, no stdin-to-file redirect)."
          : `Unsafe encryption script(s): ${violations.join("; ")}.`,
      ),
    );
  }

  // 5. Non-blocking advisory: off-site snapshot copies not configured (local-only header backup)
  if (rawCrypt !== undefined && snapshotOffsiteOf(input.plan as DeployPlan) === undefined) {
    results.push(
      policy(
        "data-encryption-offsite-header-backup",
        "Off-site copies recommended for LUKS2 header backup",
        "low",
        false,
        "No off-site snapshot copies are configured, so the LUKS2 header backup exists off the server only in your local .opscrew/crypt/ folder. Turn on `opscrew snapshot offsite on` so snapshots carry the header backup off-site too.",
      ),
    );
  }

  return results;
}
