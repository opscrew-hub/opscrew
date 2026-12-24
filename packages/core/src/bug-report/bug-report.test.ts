import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveOpsCrewHomeDir } from "../paths";
import {
  BUG_REPORT_FORM_FIELDS,
  BUG_REPORT_LABEL,
  BUG_REPORT_TITLE_PREFIX,
  type BugReportDraft,
  buildDuplicateSearchQuery,
  collectBugReportPersonalRedactions,
  computeReviewHash,
  formatBugReportApproval,
  isLikelyDuplicateTitle,
  prepareBugReport,
  readSavedBugReportAccount,
  readUserSettings,
  redactBugReportQuery,
  saveBugReportAccount,
  userSettingsFile,
} from "./index";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

function sampleDraft(overrides: Partial<BugReportDraft> = {}): BugReportDraft {
  return {
    title: "opscrew_plan crashes on empty portainer env",
    opscrewVersion: "0.2.13",
    commandOrTool: "opscrew_plan --env staging",
    harness: "Google Antigravity 1.5.20",
    environment: "Windows 11, Node.js 22.14, existing server",
    expected: "opscrew_plan returns a readable validation error naming the missing field.",
    actual: "opscrew_plan threw an unhandled TypeError while rendering the stack plan.",
    reproduction:
      "1. Run opscrew_plan in a repo with empty portainer.env. Exact stack version unknown.",
    redactedOutput: "TypeError: Cannot read properties of undefined (reading 'trim')",
    ...overrides,
  };
}

let tempRoot: string;

beforeEach(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), "opscrew-bug-report-core-"));
});

afterEach(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe("bug-report form contract (.github/ISSUE_TEMPLATE/bug-report.yml)", () => {
  it("matches every required field, title prefix, and bug label in the repository template", async () => {
    const template = await readFile(
      path.join(REPO_ROOT, ".github", "ISSUE_TEMPLATE", "bug-report.yml"),
      "utf8",
    );
    expect(template).toContain(`title: "${BUG_REPORT_TITLE_PREFIX}"`);
    expect(template).toMatch(/labels:\r?\n\s*-\s*bug\b/);
    const ids = [...template.matchAll(/^\s*id:\s*([a-z0-9-]+)\s*$/gm)].map((m) => m[1]);
    const labels = [...template.matchAll(/^\s*label:\s*(.+?)\s*$/gm)].map((m) => m[1]);
    expect(ids).toEqual(BUG_REPORT_FORM_FIELDS.map((f) => f.id));
    expect(labels).toEqual(BUG_REPORT_FORM_FIELDS.map((f) => f.label));
  });

  it("redacts synthetic secrets, private literals, truncates oversized raw output, and includes reviewHash in approval summary", () => {
    const token = fakeSecret("hcloud-token");
    const ghToken = fakeSecret("github-pat");
    const prepared = prepareBugReport(
      sampleDraft({
        commandOrTool: `HCLOUD_TOKEN=${token} opscrew provision --repo acme-secret/internal-app`,
        redactedOutput: `Authorization: Bearer ${ghToken}\n${"x".repeat(5_000)}`,
      }),
      { privateValues: ["acme-secret/internal-app"] },
    );

    expect(prepared.title).toBe("[Bug] opscrew_plan crashes on empty portainer env");
    expect(prepared.label).toBe(BUG_REPORT_LABEL);
    expect(prepared.hadRedactions).toBe(true);
    expect(prepared.outputTruncated).toBe(true);
    expect(prepared.body).not.toContain(token);
    expect(prepared.body).not.toContain(ghToken);
    expect(prepared.body).not.toContain("acme-secret/internal-app");
    expect(prepared.body).toContain("...[excerpt truncated]");
    expect(prepared.formUrl).toContain("template=bug-report.yml");
    expect(prepared.formUrl).not.toContain(token);
    expect(prepared.formUrl).not.toContain(ghToken);

    const expectedHash = computeReviewHash("octocat", prepared.title, prepared.body);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(computeReviewHash("OctoCat", prepared.title, prepared.body)).toBe(expectedHash);
    expect(computeReviewHash("other-user", prepared.title, prepared.body)).not.toBe(expectedHash);

    const approval = formatBugReportApproval({
      prepared,
      account: "octocat",
      reusedSavedAccount: true,
    });
    expect(approval).toContain(
      "Public destination: https://github.com/opscrew-hub/opscrew (label: bug)",
    );
    expect(approval).toContain(
      "Posting GitHub.com account: @octocat (remembered from previous report)",
    );
    expect(approval).toContain(`Review hash: ${expectedHash}`);
    expect(approval).toContain("Change account");
    expect(approval).toContain("gh auth login --hostname github.com");
    expect(approval).toContain(prepared.title);
  });

  it("masks the lines of a key whose first line is not in the text, in every field and the search", () => {
    const lines = fakeSecret("private-key-pem", "report").split("\n").slice(3, 6);
    const text = `the output ended with\n${lines.join("\n")}`;
    const prepared = prepareBugReport(sampleDraft({ actual: text, redactedOutput: text }));
    expect(prepared.hadRedactions).toBe(true);
    const query = redactBugReportQuery(text);
    for (const line of lines) {
      expect(prepared.body).not.toContain(line);
      expect(decodeURIComponent(prepared.formUrl)).not.toContain(line);
      expect(query).not.toContain(line);
    }
    expect(prepared.draft.actual).toMatch(/^the output ended with\n\[REDACTED:/);
  });

  it("flags oversized prefilled form URLs when content exceeds MAX_FORM_URL_LENGTH", () => {
    const bigText = "line with spaces and punctuation: <>&?=#/%\n".repeat(120);
    const prepared = prepareBugReport(
      sampleDraft({
        expected: bigText,
        actual: bigText,
        reproduction: bigText,
        redactedOutput: "error: failed to render plan\n".repeat(120),
      }),
    );
    expect(prepared.formUrlTooLong).toBe(true);
    expect(prepared.formUrl.length).toBeGreaterThan(7_500);
  });

  it("rejects drafts missing required bug-form fields", () => {
    expect(() => prepareBugReport(sampleDraft({ actual: "   " }))).toThrow(/Actual behavior/);
    expect(() => prepareBugReport(sampleDraft({ opscrewVersion: "" }))).toThrow(/OpsCrew version/);
  });

  it("automatically collects and redacts homedir, repo path, git remote owner/repo, and .opscrew/server.json addresses without --private", async () => {
    const fakeHome = path.join(tempRoot, "Users", "secret-dev-home");
    const repoRoot = path.join(tempRoot, "workspaces", "customer-billing-portal");
    const nestedCwd = path.join(repoRoot, "apps", "web");
    await mkdir(path.join(repoRoot, ".git"), { recursive: true });
    await mkdir(path.join(repoRoot, ".opscrew", "environments", "staging"), { recursive: true });
    await mkdir(path.join(repoRoot, ".opscrew", "apps", "api"), { recursive: true });
    await mkdir(nestedCwd, { recursive: true });
    await writeFile(
      path.join(repoRoot, ".git", "config"),
      '[remote "origin"]\n\turl = git@github.com:acme-private-org/customer-billing.git\n',
    );
    await writeFile(
      path.join(repoRoot, ".opscrew", "server.json"),
      JSON.stringify({
        own: { host: "203.0.113.42", publicIpv4: "198.51.100.7" },
        deployment: { ipv4: "198.51.100.88", ipv6: "2001:db8:cafe::1" },
        retarget: {
          from: { ipv4: "198.51.100.90" },
          next: { ipv6: "2001:db8:beef::2" },
          fromOwn: { host: "old-own.internal.example" },
        },
        portainer: { url: "https://nas-secret.internal:9443" },
      }),
    );
    await writeFile(
      path.join(repoRoot, ".opscrew", "environments", "staging", "server.json"),
      JSON.stringify({
        deployment: { ipv4: "203.0.113.200", ipv6: "2001:db8:stage::4" },
      }),
    );
    await writeFile(
      path.join(repoRoot, ".opscrew", "apps", "api", "server.json"),
      JSON.stringify({
        deployment: { ipv4: "203.0.113.201" },
      }),
    );

    const personal = await collectBugReportPersonalRedactions({
      cwd: nestedCwd,
      homedir: fakeHome,
    });

    const prepared = prepareBugReport(
      sampleDraft({
        commandOrTool: `opscrew deploy --cwd ${repoRoot} --key ${fakeHome}/id_ed25519`,
        actual:
          "Failed connecting to acme-private-org/customer-billing on 203.0.113.42, 198.51.100.88, 2001:db8:cafe::1, staging 203.0.113.200 / 2001:db8:stage::4, api 203.0.113.201, old-own.internal.example via https://nas-secret.internal:9443",
        redactedOutput: `Error at ${nestedCwd}/index.ts (home=${fakeHome}, org=acme-private-org, repo=customer-billing, ip=198.51.100.7, retarget=198.51.100.90/2001:db8:beef::2)`,
      }),
      { personal },
    );

    expect(prepared.hadRedactions).toBe(true);
    for (const leaked of [
      fakeHome,
      repoRoot,
      "acme-private-org",
      "customer-billing",
      "203.0.113.42",
      "198.51.100.7",
      "198.51.100.88",
      "2001:db8:cafe::1",
      "198.51.100.90",
      "2001:db8:beef::2",
      "old-own.internal.example",
      "203.0.113.200",
      "2001:db8:stage::4",
      "203.0.113.201",
      "nas-secret.internal",
    ]) {
      expect(prepared.body).not.toContain(leaked);
    }

    const query = redactBugReportQuery(
      `opscrew_plan error in ${repoRoot} acme-private-org/customer-billing 203.0.113.42 198.51.100.88 2001:db8:cafe::1 203.0.113.200`,
      { personal },
    );
    expect(query).not.toContain(repoRoot);
    expect(query).not.toContain("acme-private-org");
    expect(query).not.toContain("customer-billing");
    expect(query).not.toContain("203.0.113.42");
    expect(query).not.toContain("198.51.100.88");
    expect(query).not.toContain("2001:db8:cafe::1");
    expect(query).not.toContain("203.0.113.200");
    expect(query).toContain("opscrew_plan error");
  });
});

describe("bug-report user settings persistence", () => {
  it("uses shared resolveOpsCrewHomeDir and backs up malformed settings.json before overwriting", async () => {
    const customHome = path.join(tempRoot, "custom-opscrew-home");
    const env = { OPSCREW_HOME: customHome };
    expect(resolveOpsCrewHomeDir({ env })).toBe(customHome);
    expect(userSettingsFile({ env })).toBe(path.join(customHome, "settings.json"));

    await mkdir(customHome, { recursive: true });
    await writeFile(userSettingsFile({ env }), "{not valid json", "utf8");

    expect(await readUserSettings({ env })).toEqual({ schemaVersion: 1 });
    expect(await readSavedBugReportAccount({ env })).toBeUndefined();

    await saveBugReportAccount("octocat", { env });
    expect(await readSavedBugReportAccount({ env })).toBe("octocat");
    expect(await readFile(`${userSettingsFile({ env })}.bak`, "utf8")).toBe("{not valid json");
  });

  it("preserves unknown top-level keys written by other plugins in settings.json", async () => {
    const customHome = path.join(tempRoot, "shared-settings-home");
    const env = { OPSCREW_HOME: customHome };
    await mkdir(customHome, { recursive: true });
    await writeFile(
      userSettingsFile({ env }),
      JSON.stringify({
        schemaVersion: 1,
        otherPlugin: { theme: "dark", flags: ["a", "b"] },
        telemetryOptOut: true,
      }),
      "utf8",
    );

    await saveBugReportAccount("octocat", { env });
    const persisted = JSON.parse(await readFile(userSettingsFile({ env }), "utf8"));
    expect(persisted).toEqual({
      schemaVersion: 1,
      otherPlugin: { theme: "dark", flags: ["a", "b"] },
      telemetryOptOut: true,
      bugReport: { githubAccount: "octocat" },
    });
  });

  it("redacts own.home.sshFrom entries (both full CIDR and base address) from server.json", async () => {
    const repoDir = path.join(tempRoot, "home-ssh-from-repo");
    await mkdir(path.join(repoDir, ".opscrew"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".opscrew", "server.json"),
      JSON.stringify({
        own: {
          host: "home.internal.example",
          home: {
            sshFrom: ["198.51.100.42/32", "2001:db8:cafe::/48"],
          },
        },
      }),
      "utf8",
    );

    const personal = await collectBugReportPersonalRedactions({ cwd: repoDir });
    expect(personal.names).toEqual(
      expect.arrayContaining([
        "home.internal.example",
        "198.51.100.42/32",
        "198.51.100.42",
        "2001:db8:cafe::/48",
        "2001:db8:cafe::",
      ]),
    );

    const prepared = prepareBugReport(
      sampleDraft({
        actual: "SSH rule blocked 198.51.100.42/32 (client 198.51.100.42) and 2001:db8:cafe::/48.",
      }),
      { personal },
    );
    expect(prepared.body).not.toContain("198.51.100.42");
    expect(prepared.body).not.toContain("2001:db8:cafe::");
    expect(
      redactBugReportQuery("ssh allowlist 198.51.100.42/32 2001:db8:cafe::", { personal }),
    ).not.toMatch(/198\.51\.100\.42|2001:db8:cafe::/);
  });

  it("strips UTF-8 BOM from server.json, collects own.user / own.shares.root, masks addresses inside sshFrom CIDRs, and masks arbitrary public IPs as <ip>", async () => {
    const repoDir = path.join(tempRoot, "bom-and-public-ip-repo");
    await mkdir(path.join(repoDir, ".opscrew"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".opscrew", "server.json"),
      `\uFEFF${JSON.stringify({
        own: {
          host: "bom-host.internal.example",
          user: "aliceops",
          shares: { root: "/home/aliceops/shared-srv" },
          home: {
            sshFrom: ["198.51.100.0/24", "2001:db8:abcd::/48"],
          },
        },
        deployment: { ipv4: "203.0.113.77" },
      })}`,
      "utf8",
    );

    const personal = await collectBugReportPersonalRedactions({ cwd: repoDir });
    expect(personal.names).toEqual(
      expect.arrayContaining([
        "bom-host.internal.example",
        "aliceops",
        "/home/aliceops/shared-srv",
        "203.0.113.77",
      ]),
    );

    const prepared = prepareBugReport(
      sampleDraft({
        actual:
          "Failed for aliceops on bom-host.internal.example (203.0.113.77), sshFrom member 198.51.100.42 and 2001:db8:abcd::9, unstored public IPv4 93.184.216.34 and IPv6 2606:2800:220:1:248:1893:25c8:1946; kept private 10.200.4.1, 192.168.1.5, loopback 127.0.0.1 / ::1, link-local 169.254.1.2 / fe80::1, doc 192.0.2.9 / 2001:db8:ffff::1.",
      }),
      { personal },
    );

    expect(prepared.hadRedactions).toBe(true);
    for (const leaked of [
      "aliceops",
      "bom-host.internal.example",
      "203.0.113.77",
      "198.51.100.42",
      "2001:db8:abcd::9",
      "93.184.216.34",
      "2606:2800:220:1:248:1893:25c8:1946",
    ]) {
      expect(prepared.body).not.toContain(leaked);
    }
    expect(prepared.body).toContain("<ip>");
    expect(prepared.body).toContain(
      "kept private 10.200.4.1, 192.168.1.5, loopback 127.0.0.1 / ::1, link-local 169.254.1.2 / fe80::1, doc 192.0.2.9 / 2001:db8:ffff::1.",
    );

    const query = redactBugReportQuery(
      "connect failed 93.184.216.34 198.51.100.42 2606:2800:220:1:248:1893:25c8:1946 127.0.0.1",
      { personal },
    );
    expect(query).toBe("connect failed <ip> <ip> <ip> 127.0.0.1");
  });

  it("masks IPv4 ending a sentence, masks IPv6 beside single colons, and leaves :: namespace text untouched", () => {
    expect(redactBugReportQuery("deployed to 5.6.7.8.")).toBe("deployed to <ip>.");
    expect(redactBugReportQuery("version 1.2.3.4.5 stays")).toBe("version 1.2.3.4.5 stays");
    expect(redactBugReportQuery("connect to 2a01:4f8::1: Connection refused")).toBe(
      "connect to <ip>: Connection refused",
    );
    expect(redactBugReportQuery("ip:2a01:4f8::1")).toBe("ip:<ip>");
    expect(redactBugReportQuery("x :2a01:4f8::1: failed")).toBe("x :<ip>: failed");
    expect(redactBugReportQuery("std::string abc::def Foo::bar")).toBe(
      "std::string abc::def Foo::bar",
    );

    const prepared = prepareBugReport(
      sampleDraft({
        actual: "compiler error in std::string abc::def Foo::bar",
      }),
    );
    expect(prepared.hadRedactions).toBe(false);
    expect(prepared.body).toContain("compiler error in std::string abc::def Foo::bar");
  });

  it("builds redacted duplicate search queries, matches likely duplicate titles, and shows possible duplicates in approvalText", () => {
    expect(
      buildDuplicateSearchQuery(
        "[Bug] opscrew_plan --private crashes with [REDACTED:hcloud-token] on <ip> for empty portainer env",
      ),
    ).toBe("opscrew_plan private crashes empty portainer env");

    expect(
      isLikelyDuplicateTitle(
        "[Bug] opscrew_plan crashes on empty portainer env",
        "opscrew_plan crashes on empty portainer env!",
      ),
    ).toBe(true);
    expect(
      isLikelyDuplicateTitle(
        "[Bug] aws provision fails on empty cloudflare ipv4 ranges",
        "[Bug] aws provision fails with empty cloudflare ipv4 ranges",
      ),
    ).toBe(true);
    expect(
      isLikelyDuplicateTitle(
        "[Bug] aws provision fails on OIDC provider",
        "[Bug] aws destroy fails on S3 bucket deletion",
      ),
    ).toBe(false);

    const prepared = prepareBugReport(sampleDraft());
    const approval = formatBugReportApproval({
      prepared,
      account: "alice",
      possibleDuplicates: [
        {
          number: 42,
          title: "[Bug] opscrew_plan crashes on empty portainer env",
          url: "https://github.com/opscrew-hub/opscrew/issues/42",
          state: "OPEN",
        },
      ],
    });
    expect(approval).toContain("Possible existing issues");
    expect(approval).toContain("#42 [OPEN]");
  });
});
