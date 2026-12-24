// Revision guard for AZURE_MANAGED_PROVIDER.workflowTemplate (feature 061, plan design 4).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { AzureTarget } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { AZURE_MANAGED_PROVIDER, AZURE_WORKFLOW_ACTIONS, renderAzureDeployWorkflow } from "./index";
import { StandaloneAzureTargetSchema } from "./schema";

const ACTION_COMMIT =
  /(?<![\w./-])((?:https?:\/\/[\w.-]+(?::\d+)?\/)?[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*)@[0-9a-f]{40}(?: # \S+)?/g;
const PINNED_USES = /^\s*uses:\s+[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*@[0-9a-f]{40} # v\d+\.\d+\.\d+\s*$/;
const SNAPSHOT = fileURLToPath(new URL("./__snapshots__/workflow-revision.txt", import.meta.url));

interface Entry {
  key: string;
  id: string;
  revision: number;
  digest: string;
}

const digest = (text: string) =>
  `sha256:${createHash("sha256")
    .update(text.replace(/\r\n/g, "\n").replace(ACTION_COMMIT, (_m, a: string) => `${a}@<pin>`))
    .digest("hex")}`;

const formatTable = (rows: readonly Entry[]) =>
  rows.map((e) => `${e.key} ${e.id}@${e.revision} ${e.digest}\n`).join("");

const parseTable = (text: string): Entry[] =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [key = "", tpl = "", hash = ""] = line.split(" ");
      const [id = "", rev = ""] = tpl.split("@");
      return { key, id, revision: Number(rev), digest: hash };
    });

const unbumped = (recorded: readonly Entry[], current: readonly Entry[]) => {
  const before = new Map(recorded.map((e) => [e.key, e]));
  return current.flatMap((e) => {
    const old = before.get(e.key);
    return old !== undefined && old.revision === e.revision && old.digest !== e.digest
      ? [`${e.key} changed: bump AZURE_MANAGED_PROVIDER.workflowTemplate.revision`]
      : [];
  });
};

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

const render = (target: AzureTarget) =>
  renderAzureDeployWorkflow({
    appName: "shop",
    environment: "prod",
    workflowPath: ".github/workflows/opscrew-deploy.yml",
    branch: "main",
    target,
  });

const FIXTURES: readonly { name: string; target: AzureTarget }[] = [
  { name: "container-apps", target: targetFor("container-apps") },
  { name: "app-service", target: targetFor("app-service") },
  { name: "vm-compose", target: targetFor("vm-compose") },
];

describe("Azure workflow template revision guard (061)", () => {
  it("sets workflowTemplate to azure-deploy and pins every action as owner/name@<sha> # vX.Y.Z", () => {
    expect(AZURE_MANAGED_PROVIDER.workflowTemplate).toEqual({
      id: "azure-deploy",
      revision: expect.any(Number),
    });
    for (const { target } of FIXTURES) {
      const uses = render(target)
        .content.split("\n")
        .filter((line) => /^\s*uses:/.test(line));
      expect(uses.length).toBeGreaterThan(0);
      for (const line of uses) expect(line, line).toMatch(PINNED_USES);
    }
  });

  it("ignores an action pin refresh and flags an unbumped content change", () => {
    const first = FIXTURES[0] as { name: string; target: AzureTarget };
    const wf = render(first.target);
    const refreshed = wf.content.replaceAll(
      AZURE_WORKFLOW_ACTIONS.checkout,
      `actions/checkout@${"f".repeat(40)} # v9.9.9`,
    );
    expect(refreshed).not.toBe(wf.content);
    expect(digest(refreshed)).toBe(digest(wf.content));

    const key = `${first.name}:${wf.path}`;
    const row = (hash: string): Entry => ({ key, id: "azure-deploy", revision: 1, digest: hash });
    expect(unbumped([row(`sha256:${"a".repeat(64)}`)], [row(`sha256:${"b".repeat(64)}`)])).toEqual([
      `${key} changed: bump AZURE_MANAGED_PROVIDER.workflowTemplate.revision`,
    ]);
  });

  it("matches the recorded digest table or has a bumped revision", async () => {
    const template = AZURE_MANAGED_PROVIDER.workflowTemplate;
    const current: Entry[] =
      template === undefined
        ? []
        : FIXTURES.map(({ name, target }) => {
            const file = render(target);
            return {
              key: `${name}:${file.path}`,
              id: template.id,
              revision: template.revision,
              digest: digest(file.content),
            };
          });
    const recorded = existsSync(SNAPSHOT) ? parseTable(readFileSync(SNAPSHOT, "utf8")) : [];
    const stale = unbumped(recorded, current);
    expect(stale, stale.join("\n")).toEqual([]);
    await expect(formatTable(current)).toMatchFileSnapshot(SNAPSHOT);
  });
});

describe("what the image is built from (#540)", () => {
  const workflow = (extra: object = {}) =>
    AZURE_MANAGED_PROVIDER.renderWorkflow?.({
      appName: "shop",
      environment: "prod",
      branch: "main",
      target: targetFor("container-apps"),
      ...extra,
    })?.content ?? "";

  it("builds the app's own Dockerfile, with the values a browser gets anyway", () => {
    const content = workflow({
      dockerfile: "apps/web/Dockerfile",
      buildArgs: { VITE_API: "https://a.example/$(id)", VITE_TEXT: "${{ secrets.X }}" },
    });
    expect(content).toMatch(
      /docker .*build.* -f "\$DOCKERFILE" --build-arg VITE_API --build-arg VITE_TEXT -t/,
    );
    expect(content).toContain('DOCKERFILE: "apps/web/Dockerfile"');
    // A value is in the step's environment only, never in its script, and is no expression.
    expect(content).toContain('VITE_API: "https://a.example/$(id)"');
    expect(content.split("https://a.example/")).toHaveLength(2);
    expect(content).toContain("VITE_TEXT: \"${{ '${{' }} secrets.X }}\"");
  });

  it("stays as it was without them", () => {
    expect(workflow()).not.toMatch(/DOCKERFILE|--build-arg/);
  });
});
