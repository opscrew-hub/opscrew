/**
 * `opscrew provision` when it publishes only a database's promotion, while the app's zone moves to
 * another Cloudflare account (T10022): what the command says about it.
 */
import type { ProvisionResult } from "@opscrew/agents";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../ui/__fixtures__/harness";
import { stagingProjects } from "../ui/__fixtures__/snapshots";

const fake = vi.hoisted(() => ({ result: undefined as unknown }));

vi.mock("@opscrew/agents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@opscrew/agents")>()),
  runProvision: async () => fake.result,
}));

const { setup } = stagingProjects();
const HASH = "b8".repeat(32);
const base: ProvisionResult = { applied: false, outputs: {}, promotion: { resumed: false } };
beforeEach(() => {
  fake.result = base;
});

describe("opscrew provision that publishes a promotion", () => {
  it("--plan-only lists the secrets' hash with the command that approves it, and asks for no key", async () => {
    fake.result = { ...base, promotion: { secretsHash: HASH, resumed: false } };
    const ctx = await setup();
    expect(await run(ctx, "provision", "--env", "staging", "--plan-only"), ctx.errors).toBe(0);
    expect(ctx.output).toContain("deploy secrets of the promoted database");
    expect(ctx.output).toContain(`--approve ${HASH}`);
    expect(ctx.output).not.toContain("age key");
  });

  it.each([["--plan-only"], []])(
    "names no plan that matches and no next check (%s)",
    async (...args) => {
      const ctx = await setup();
      expect(await run(ctx, "provision", "--env", "staging", ...args), ctx.errors).toBe(0);
      expect(ctx.output).not.toContain("Nothing to apply");
      expect(ctx.output).not.toContain("opscrew verify");
    },
  );

  it("says how to go on by hand with a branch that isn't pushed", async () => {
    fake.result = {
      ...base,
      branch: "opscrew/deploy-setup",
      base: "main",
      published: true,
      pushed: false,
    };
    const ctx = await setup();
    expect(await run(ctx, "provision", "--env", "staging"), ctx.errors).toBe(0);
    expect(ctx.output.replace(/\s+/g, " ")).toContain(
      "git push -u origin opscrew/deploy-setup`), open a pull request into main and merge it",
    );
  });
});
