// Revision guard for AZURE_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { AzureTarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AZURE_MANAGED_PROVIDER, AZURE_WORKFLOW_ACTIONS, renderAzureDeployWorkflow } from "./index";
import { StandaloneAzureTargetSchema } from "./schema";

const TABLE = "./__snapshots__/workflow-revision.txt";
const ACTION_COMMIT = /(?<![\w./-])([\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;
const PINNED_USES = /^\s*uses:\s+[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/;

function normalizedDigest(text: string): string {
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(ACTION_COMMIT, (_m, action: string) => `${action}@<pin>`);
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
}

function targetFor(compute: AzureTarget["compute"]): AzureTarget {
  return StandaloneAzureTargetSchema.parse({
    provider: "azure",
    mode: "azure-managed",
    preset: "balanced",
    region: "westeurope",
    compute,
    components: {
      compute: {
        service: compute,
        config: {},
        monthlyCostUsd: 20,
        why: "fixture",
      },
    },
  });
}

const FIXTURES: readonly { name: string; target: AzureTarget }[] = [
  { name: "container-apps", target: targetFor("container-apps") },
  { name: "app-service", target: targetFor("app-service") },
  { name: "vm-compose", target: targetFor("vm-compose") },
];

interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

const template = AZURE_MANAGED_PROVIDER.workflowTemplate;

function entries(): Entry[] {
  if (template === undefined) return [];
  return FIXTURES.map(({ name, target }) => {
    const file = renderAzureDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target,
    });
    return {
      key: `${name}:${file.path}`,
      id: template.id,
      revision: template.revision,
      digest: normalizedDigest(file.content),
    };
  });
}

const formatTable = (table: readonly Entry[]) =>
  table.map((e) => `${e.key} ${e.id}@${e.revision} ${e.digest}\n`).join("");

function parseTable(text: string): Entry[] {
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => {
      const [key = "", tpl = "", digest = ""] = line.split(" ");
      const [id = "", rev = ""] = tpl.split("@");
      return { key, id, revision: Number(rev), digest };
    });
}

function unbumped(recorded: readonly Entry[], current: readonly Entry[]): string[] {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump AZURE_MANAGED_PROVIDER.workflowTemplate.revision`]
      : [];
  });
}

describe("Azure workflow template revision guard (061)", () => {
  it("sets workflowTemplate to azure-deploy and pins every action as owner/name@<sha> # vX.Y.Z", () => {
    expect(AZURE_MANAGED_PROVIDER.workflowTemplate).toEqual({
      id: "azure-deploy",
      revision: expect.any(Number),
    });
    for (const { target } of FIXTURES) {
      const wf = renderAzureDeployWorkflow({
        appName: "shop",
        environment: "prod",
        workflowPath: ".github/workflows/opscrew-deploy.yml",
        branch: "main",
        target,
      });
      const usesLines = wf.content.split("\n").filter((line) => /^\s*uses:/.test(line));
      expect(usesLines.length).toBeGreaterThan(0);
      for (const line of usesLines) {
        expect(line, line).toMatch(PINNED_USES);
      }
    }
  });

  it("ignores an action pin refresh and flags an unbumped content change", () => {
    const wf = renderAzureDeployWorkflow({
      appName: "shop",
      environment: "prod",
      workflowPath: ".github/workflows/opscrew-deploy.yml",
      branch: "main",
      target: targetFor("container-apps"),
    });
    const refreshed = wf.content.replaceAll(
      AZURE_WORKFLOW_ACTIONS.checkout,
      `actions/checkout@${"f".repeat(40)} # v9.9.9`,
    );
    expect(refreshed).not.toBe(wf.content);
    expect(normalizedDigest(refreshed)).toBe(normalizedDigest(wf.content));

    const entry = (digest: string, revision = 1): Entry => ({
      key: "container-apps:.github/workflows/opscrew-deploy.yml",
      id: "azure-deploy",
      revision,
      digest,
    });
    expect(
      unbumped([entry(`sha256:${"a".repeat(64)}`)], [entry(`sha256:${"b".repeat(64)}`)]),
    ).toEqual([
      "container-apps:.github/workflows/opscrew-deploy.yml changed: bump AZURE_MANAGED_PROVIDER.workflowTemplate.revision",
    ]);
  });

  it("matches the recorded digest table or has a bumped revision", async () => {
    const current = entries();
    const recorded = existsSync(new URL(TABLE, import.meta.url))
      ? parseTable(readFileSync(new URL(TABLE, import.meta.url), "utf8"))
      : [];
    const stale = unbumped(recorded, current);
    expect(stale, stale.join("\n")).toEqual([]);
    await expect(formatTable(current)).toMatchFileSnapshot(TABLE);
  });
});
