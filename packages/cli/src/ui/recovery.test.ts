import { agePostQuantumAvailable, agePostQuantumDefault, generateAgeIdentity } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { withServices } from "../deps";
import { createTestContext } from "../test-context";
import { ScriptedPrompts } from "./__fixtures__/harness";
import { recoveryOptions } from "./recovery";

const NEEDS_PQ = "(needs Node.js 24.15 or later)";
const legacy = () => generateAgeIdentity(undefined, { postQuantum: false }).recipient;
const hybrid = () => generateAgeIdentity(undefined, { postQuantum: true }).recipient;

/** `recoveryOptions` in a terminal whose prompts answer `answers` in turn. */
function terminal(answers: string[], keyOut?: string, main?: string) {
  const prompts = new ScriptedPrompts(answers);
  const ctx = withServices(createTestContext({ isInteractive: true }), { prompts });
  const recovery = recoveryOptions(ctx, keyOut, main).recovery;
  if (recovery === undefined) throw new Error("expected the first copy's prompts");
  return { prompts, recovery };
}

/** The line the backup prompt refused `answer` with; it never repeats the answer. */
async function refusal(ask: () => Promise<unknown>, answer: string): Promise<string> {
  const error = await ask().then(
    () => undefined,
    (thrown: unknown) => thrown as Error,
  );
  if (error === undefined) throw new Error("expected the backup key to be refused");
  const line = error.message.split(" rejected: ")[1] ?? "";
  expect(line).not.toContain(answer);
  expect(line).not.toContain(answer.slice(0, 18));
  return line;
}

describe("recoveryOptions' first-copy prompts", () => {
  it.skipIf(!agePostQuantumAvailable())(
    `accept a post-quantum key and a post-quantum backup ${NEEDS_PQ}`,
    async () => {
      const [own, backup] = [hybrid(), hybrid()];
      const { recovery } = terminal([own, backup]);
      expect(await recovery.recipient?.()).toBe(own);
      expect(await recovery.backup?.()).toBe(backup);
    },
  );

  it("accept a legacy key and a legacy backup, and an empty backup", async () => {
    const [own, backup] = [legacy(), legacy()];
    const { recovery } = terminal([own, backup, ""]);
    expect(await recovery.recipient?.()).toBe(own);
    expect(await recovery.backup?.()).toBe(backup);
    expect(await recovery.backup?.()).toBeUndefined();
  });

  it.skipIf(!agePostQuantumAvailable())(
    `refuse a legacy backup for a post-quantum key, saying which kind to paste ${NEEDS_PQ}`,
    async () => {
      const backup = legacy();
      const { recovery } = terminal([hybrid(), backup]);
      await recovery.recipient?.();
      expect(await refusal(() => recovery.backup?.() ?? Promise.resolve(), backup)).toBe(
        "Your main key is a post-quantum age key: paste a post-quantum backup key (age1pq1…), or leave this empty.",
      );
    },
  );

  it.skipIf(!agePostQuantumAvailable())(
    `refuse a post-quantum backup for a legacy key ${NEEDS_PQ}`,
    async () => {
      const backup = hybrid();
      const { recovery } = terminal([legacy(), backup]);
      await recovery.recipient?.();
      expect(await refusal(() => recovery.backup?.() ?? Promise.resolve(), backup)).toBe(
        "Your main key is a legacy age key: paste a legacy backup key (age1…), or leave this empty.",
      );
    },
  );

  it.skipIf(!agePostQuantumAvailable())(
    `with a new key, refuse a backup of the other kind than the key OpsCrew makes ${NEEDS_PQ}`,
    async () => {
      const postQuantum = agePostQuantumDefault();
      const backup = postQuantum ? legacy() : hybrid();
      const expected = postQuantum
        ? "Your new key is a post-quantum age key: paste a post-quantum backup key (age1pq1…), or leave this empty."
        : "Your new key is a legacy age key: paste a legacy backup key (age1…), or leave this empty. Or update Node.js to 24.15 or later, which makes post-quantum keys.";
      // --key-out names the file: only the backup is asked.
      const flag = terminal([backup], "/keys/age.txt");
      expect(await refusal(() => flag.recovery.backup?.() ?? Promise.resolve(), backup)).toBe(
        expected,
      );
      // Asked in the terminal: no own key, then the new key's file.
      const asked = terminal(["", "/keys/age.txt", backup]);
      expect(await asked.recovery.recipient?.()).toBeUndefined();
      await asked.recovery.keyOut?.();
      expect(await refusal(() => asked.recovery.backup?.() ?? Promise.resolve(), backup)).toBe(
        expected,
      );
    },
  );

  it.skipIf(!agePostQuantumAvailable())(
    `with a --recipient main key, refuse a backup of its other kind ${NEEDS_PQ}`,
    async () => {
      const [backup, same] = [legacy(), hybrid()];
      const { recovery } = terminal([backup, same], undefined, hybrid());
      expect(await refusal(() => recovery.backup?.() ?? Promise.resolve(), backup)).toBe(
        "Your main key is a post-quantum age key: paste a post-quantum backup key (age1pq1…), or leave this empty.",
      );
      expect(await recovery.backup?.()).toBe(same);
    },
  );
});
