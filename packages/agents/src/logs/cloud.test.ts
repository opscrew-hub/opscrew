import type { ManagedCloudLogLine } from "@opscrew/contracts";
import { fakeSecret } from "@opscrew/core/testing";
import type { DeployPlan } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { cloudLogs } from "./cloud";

/** What the cloud's log store answers. */
const store = vi.hoisted(() => ({
  lines: [] as ManagedCloudLogLine[],
  asked: {} as object,
}));
vi.mock("../aws", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../aws")>()),
  runAwsLogs: async () => ({ logGroup: "group", lines: store.lines }),
}));
vi.mock("../azure", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../azure")>()),
  runAzureLogs: async (_deps: unknown, { plan, ...asked }: { plan: DeployPlan }) => {
    store.asked = asked;
    const onServer = plan.target.provider === "azure" && plan.target.compute === "vm-compose";
    return { ...(onServer ? { server: "vm" } : { workspaceId: "workspace" }), lines: store.lines };
  },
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

describe("the logs of an app on its own server at a cloud (feature 110)", () => {
  const readOn = async (provider: string, compute: string, options: object = {}) => {
    const base = testPlan({ deployed: true });
    const target = { ...base.target, provider, compute };
    const plan = { ...base, target } as unknown as DeployPlan;
    return (await cloudLogs(await createTestPhaseDeps(), plan, { tail: 100, ...options })).first;
  };

  it("says what of them can be missing", async () => {
    store.lines = logged(["one"]);
    expect(await readOn("gcp", "compute-engine")).toMatch(/1 line\. .*about a minute late\.$/);
    expect(await readOn("gcp", "cloud-run")).toMatch(/1 line$/);
    expect(await readOn("azure", "vm-compose")).toMatch(/^The server vm: 1 line\. .*4 KB.*newest/);
    expect(await readOn("azure", "container-apps")).toMatch(/1 line$/);
    store.lines = [];
    expect(await readOn("gcp", "compute-engine")).toMatch(/0 lines\. .*opscrew provision.*deploy/);
  });

  it("reads one part on Azure's alone, and follows none", async () => {
    await readOn("azure", "vm-compose", { service: "mailer" });
    expect(store.asked).toMatchObject({ service: "mailer", limit: 100 });
    for (const [provider, compute, option, said] of [
      ["azure", "vm-compose", { follow: true }, /can't follow/],
      ["azure", "container-apps", { service: "mailer" }, /can't pick/],
      ["gcp", "compute-engine", { service: "mailer" }, /can't pick/],
    ] as const) {
      await expect(readOn(provider, compute, option)).rejects.toThrow(said);
    }
  });
});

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

  it.each(["azure", "gcp"] as const)(
    "drops the open end of a line the server cut short on %s",
    async (provider) => {
      const token = fakeSecret("github-pat", "cloud-cut");
      const phrase = "correct horse battery staple";
      const marker = " [cut by OpsCrew]";
      store.lines = logged([
        `token is ${token.slice(0, 12)}${marker}`,
        `phrase ${phrase.slice(0, 17)}${marker}`,
        "a whole line",
      ]);
      const base = testPlan({ deployed: true });
      const plan = { ...base, target: { ...base.target, provider } } as unknown as DeployPlan;
      const deps = await createTestPhaseDeps();
      deps.redactor.addLiteral(phrase, "phrase");
      const texts: string[] = [];
      for await (const line of await cloudLogs(deps, plan, { tail: 100 })) texts.push(line.text);
      expect(texts).toEqual([`token is ${marker}`, `phrase ${marker}`, "a whole line"]);
    },
  );

  it.each(["azure", "gcp"] as const)(
    "leaves out what follows a game's password parameter on %s, in the game's lines only",
    async (provider) => {
      const line = "run ./game -adminpassword sesame1";
      store.lines = logged([line, line]).map((one, i) => ({
        ...one,
        stream: i === 0 ? "app" : "db",
      }));
      const base = testPlan({ deployed: true });
      const target = { ...base.target, provider };
      const gameServer = { runtime: "docker" as const };
      const plan = { ...base, target, gameServer } as unknown as DeployPlan;
      const texts: string[] = [];
      const deps = await createTestPhaseDeps();
      for await (const one of await cloudLogs(deps, plan, { tail: 100 })) texts.push(one.text);
      expect(texts).toEqual(["run ./game -adminpassword [REDACTED]", line]);
    },
  );
});
