import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { CANCEL, ScriptedPrompts } from "./__fixtures__/harness";
import { encryptedKeyPrompt } from "./encrypted-key-prompt";

const question = { file: ".env.prod", tool: "dotenvx", keyName: "private key", text: true };

describe("encryptedKeyPrompt", () => {
  it("asks once with a masked prompt", async () => {
    const key = fakeSecret("generic-password", "runner-key");
    const prompts = new ScriptedPrompts([key]);
    const ask = encryptedKeyPrompt(prompts);
    expect(await ask(question)).toBe(key);
    expect(await ask(question)).toBe(key);
    expect(prompts.calls).toEqual([
      {
        kind: "password",
        message:
          "The environment's runner needs the key that opens .env.prod: its dotenvx private key, or the path of your dotenvx key file",
      },
    ]);
  });

  it("asks for the file alone where the key is no text", async () => {
    const prompts = new ScriptedPrompts(["app.key"]);
    await encryptedKeyPrompt(prompts)({
      file: ".env.prod",
      tool: "git-crypt",
      keyName: "key file",
      text: false,
    });
    expect(prompts.calls[0]?.message).toBe(
      "The environment's runner needs the key that opens .env.prod: the path of your git-crypt key file",
    );
  });

  it("stops plainly when the user cancels", async () => {
    await expect(encryptedKeyPrompt(new ScriptedPrompts([CANCEL]))(question)).rejects.toMatchObject(
      { code: "APPROVAL_REFUSED" },
    );
  });
});
