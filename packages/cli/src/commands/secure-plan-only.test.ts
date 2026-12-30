import type { PublicSshResult } from "@opscrew/agents";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { run } from "../ui/__fixtures__/harness";
import { type AgentCall, lastCall, stagingProjects } from "../ui/__fixtures__/snapshots";

const fake = vi.hoisted(() => ({
  calls: [] as AgentCall[],
  result: undefined as PublicSshResult | undefined,
}));

vi.mock("@opscrew/agents", async (importOriginal) => {
  const agents = await importOriginal<typeof import("@opscrew/agents")>();
  const faked = (name: string) => async (deps: AgentCall["deps"], options: unknown) => {
    fake.calls.push({ name, deps, args: [options] });
    return fake.result;
  };
  return {
    ...agents,
    closePublicSsh: faked("closePublicSsh"),
    openPublicSsh: faked("openPublicSsh"),
  };
});

const { setup } = stagingProjects();
const APP = "a".repeat(64);
const DATA = "b".repeat(64);

beforeEach(() => {
  fake.calls.length = 0;
  fake.result = {
    open: true,
    hostPlanHashes: [APP, DATA],
    hostApplied: false,
    pendingHostPlans: [
      { server: "app", hash: APP },
      { server: "data", hash: DATA },
    ],
  };
});

describe("secure --close-public-ssh|--open-public-ssh --plan-only (#750)", () => {
  it.each([
    ["closePublicSsh", "--close-public-ssh"],
    ["openPublicSsh", "--open-public-ssh"],
  ])(
    "lists %s's plans with the command that applies them, and says what it wrote",
    async (phase, flag) => {
      const ctx = await setup();
      expect(await run(ctx, "secure", flag, "--env", "staging", "--plan-only"), ctx.errors).toBe(0);
      expect(lastCall(fake.calls, phase).args[0]).toMatchObject({ planOnly: true });
      expect(ctx.output).toMatch(new RegExp(`public SSH on server app: +${APP}`));
      expect(ctx.output).toMatch(new RegExp(`public SSH on server data: +${DATA}`));
      expect(ctx.output).toContain(
        `opscrew secure ${flag} --env staging --approve ${APP} --approve ${DATA}`,
      );
      expect(ctx.output).toContain(
        "opscrew/plan.yaml is as it was before. Nothing else was changed.",
      );
    },
  );

  it("says so when no plan changes anything", async () => {
    fake.result = { open: true, hostPlanHashes: [], hostApplied: false, pendingHostPlans: [] };
    const ctx = await setup();
    expect(await run(ctx, "secure", "--close-public-ssh", "--env", "staging", "--plan-only")).toBe(
      0,
    );
    expect(ctx.output).toContain("Nothing to apply: the firewalls already match.");
    expect(ctx.output).not.toContain("--approve");
  });

  it("names the plans that still follow when none waits now", async () => {
    const why = "The host plan for the game server's limits follows once the server answers.";
    fake.result = {
      open: true,
      hostPlanHashes: [],
      hostApplied: false,
      pendingHostPlans: [],
      provision: { applied: false, later: [{ plan: "the host plan for the limits", why }] },
    } as unknown as PublicSshResult;
    const ctx = await setup();
    expect(await run(ctx, "secure", "--close-public-ssh", "--env", "staging", "--plan-only")).toBe(
      0,
    );
    expect(ctx.output).toContain("No plan waits for approval now, but something is left.");
    expect(ctx.output).toContain(why);
    expect(ctx.output).toContain("`opscrew secure --close-public-ssh --env staging` goes on");
    expect(ctx.output).not.toContain("Nothing to apply");
  });

  it("sends a plan that needs a typed name to a terminal, with no --approve command", async () => {
    const hash = "c".repeat(64);
    fake.result = {
      ...(fake.result as PublicSshResult),
      provision: {
        applied: false,
        cloudflarePlanHash: hash,
        cloudflarePlanDeletes: true,
        typedNames: { [hash]: { phrase: "shop", deletes: true } },
        notChecked: [{ text: "the server's runner" }],
      } as unknown as NonNullable<PublicSshResult["provision"]>,
    };
    const ctx = await setup();
    expect(
      await run(ctx, "secure", "--open-public-ssh", "--env", "staging", "--plan-only"),
      ctx.errors,
    ).toBe(0);
    expect(ctx.output).toContain(hash);
    expect(ctx.output).toContain(APP);
    expect(ctx.output).toContain('("shop")');
    expect(ctx.output).toMatch(
      /run this in a terminal[^\n]*:\n\n {4}opscrew secure --open-public-ssh --env staging\n/,
    );
    expect(ctx.output).not.toMatch(/--approve [0-9a-f]{64}/);
    expect(ctx.output).toContain("Not checked here: the server's runner.");
  });

  it("doesn't say the plan is as it was when someone changed it meanwhile", async () => {
    fake.result = { ...(fake.result as PublicSshResult), planLeft: true };
    const ctx = await setup();
    expect(await run(ctx, "secure", "--close-public-ssh", "--env", "staging", "--plan-only")).toBe(
      0,
    );
    expect(ctx.output).toContain("was not put back");
    expect(ctx.output).not.toContain("as it was before");
  });

  it("gives the phase no planOnly without the flag", async () => {
    const ctx = await setup();
    await run(ctx, "secure", "--close-public-ssh", "--env", "staging");
    expect(lastCall(fake.calls, "closePublicSsh").args[0]).not.toHaveProperty("planOnly");
  });
});
