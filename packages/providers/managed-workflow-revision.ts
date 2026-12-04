/**
 * Shared revision-guard test suite for managed-cloud provider deploy workflows (feature 061,
 * plan design 4). Keeps AWS, Azure and Google Cloud guarded by one implementation.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ACTION_COMMIT = /(?<![\w./-])([\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;
const PINNED_USES = /^\s*uses:\s+[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/;

interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

export function normalizedWorkflowDigest(text: string): string {
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(ACTION_COMMIT, (_m, action: string) => `${action}@<pin>`);
  return `sha256:${createHash("sha256").update(normalized).digest("hex")}`;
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

function unbumped(
  recorded: readonly Entry[],
  current: readonly Entry[],
  providerSymbol: string,
): string[] {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump ${providerSymbol}.workflowTemplate.revision`]
      : [];
  });
}

export interface ManagedWorkflowRevisionSuiteOptions<TTarget> {
  readonly label: string;
  readonly providerSymbol: string;
  readonly expectedTemplateId: string;
  readonly provider: {
    readonly workflowTemplate?: { readonly id: string; readonly revision: number };
  };
  readonly checkoutAction: string;
  readonly fixtures: readonly { readonly name: string; readonly target: TTarget }[];
  readonly render: (target: TTarget) => { readonly path: string; readonly content: string };
  readonly snapshotUrl: URL;
}

export function defineManagedWorkflowRevisionSuite<TTarget>(
  options: ManagedWorkflowRevisionSuiteOptions<TTarget>,
): void {
  const {
    label,
    providerSymbol,
    expectedTemplateId,
    provider,
    checkoutAction,
    fixtures,
    render,
    snapshotUrl,
  } = options;
  const snapshotPath = fileURLToPath(snapshotUrl);
  const template = provider.workflowTemplate;

  const entries = (): Entry[] => {
    if (template === undefined) return [];
    return fixtures.map(({ name, target }) => {
      const file = render(target);
      return {
        key: `${name}:${file.path}`,
        id: template.id,
        revision: template.revision,
        digest: normalizedWorkflowDigest(file.content),
      };
    });
  };

  describe(`${label} workflow template revision guard (061)`, () => {
    it(`sets workflowTemplate to ${expectedTemplateId} and pins every action as owner/name@<sha> # vX.Y.Z`, () => {
      expect(provider.workflowTemplate).toEqual({
        id: expectedTemplateId,
        revision: expect.any(Number),
      });
      for (const { target } of fixtures) {
        const wf = render(target);
        const usesLines = wf.content.split("\n").filter((line) => /^\s*uses:/.test(line));
        expect(usesLines.length).toBeGreaterThan(0);
        for (const line of usesLines) {
          expect(line, line).toMatch(PINNED_USES);
        }
      }
    });

    it("ignores an action pin refresh and flags an unbumped content change", () => {
      const first = fixtures[0];
      if (first === undefined) throw new Error("At least one fixture is required.");
      const wf = render(first.target);
      const refreshed = wf.content.replaceAll(
        checkoutAction,
        `actions/checkout@${"f".repeat(40)} # v9.9.9`,
      );
      expect(refreshed).not.toBe(wf.content);
      expect(normalizedWorkflowDigest(refreshed)).toBe(normalizedWorkflowDigest(wf.content));

      const key = `${first.name}:${wf.path}`;
      const entry = (digest: string, revision = 1): Entry => ({
        key,
        id: expectedTemplateId,
        revision,
        digest,
      });
      expect(
        unbumped(
          [entry(`sha256:${"a".repeat(64)}`)],
          [entry(`sha256:${"b".repeat(64)}`)],
          providerSymbol,
        ),
      ).toEqual([`${key} changed: bump ${providerSymbol}.workflowTemplate.revision`]);
    });

    it("matches the recorded digest table or has a bumped revision", async () => {
      const current = entries();
      const recorded = existsSync(snapshotPath)
        ? parseTable(readFileSync(snapshotPath, "utf8"))
        : [];
      const stale = unbumped(recorded, current, providerSymbol);
      expect(stale, stale.join("\n")).toEqual([]);
      await expect(formatTable(current)).toMatchFileSnapshot(snapshotPath);
    });
  });
}
