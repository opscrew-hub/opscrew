import type { ManagedCloudLogLine } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { cloudLogs } from "./cloud";

/** What the cloud's log store answers. */
const store = vi.hoisted(() => ({ lines: [] as ManagedCloudLogLine[] }));
vi.mock("../aws", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../aws")>()),
  runAwsLogs: async () => ({ logGroup: "group", lines: store.lines }),
}));
vi.mock("../azure", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../azure")>()),
  runAzureLogs: async () => ({ workspaceId: "workspace", lines: store.lines }),
}));
vi.mock("../gcp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../gcp")>()),
  runGcpLogs: async () => ({ serviceName: "service", lines: store.lines }),
}));

/** Lines logged a second apart. */
const logged = (texts: readonly string[]): ManagedCloudLogLine[] =>
  texts.map((message, i) => ({
    timestamp: new Date(Date.UTC(2026, 9, 11, 11, 0, i)).toISOString(),
    stream: "app",
    message,
  }));

async function read(provider: "aws" | "azure" | "gcp"): Promise<string[]> {
  const base = testPlan({ deployed: true });
  const plan = { ...base, target: { ...base.target, provider } } as unknown as DeployPlan;
  const texts: string[] = [];
  const deps = await createTestPhaseDeps();
  for await (const line of await cloudLogs(deps, plan, { tail: 100 })) texts.push(line.text);
  return texts;
}

describe("cloudLogs", () => {
  beforeEach(() => {
    store.lines = [];
  });

  it.each(["aws", "azure", "gcp"] as const)(
    "masks a key the app printed over several lines on %s, also one the lines start inside",
    async (provider) => {
      const key = fakeSecret("private-key-pem", "cloud").split("\n");
      // Newest first, as a store may answer.
      store.lines = logged([...key.slice(4), "after it", ...key, "last"]).reverse();
      const texts = await read(provider);
      expect(texts).toHaveLength(key.length * 2 - 2);
      expect(texts).toContain("after it");
      expect(texts.at(-1)).toBe("last");
      for (const line of key.slice(1, -1)) expect(texts.join("\n")).not.toContain(line);
    },
  );
});
