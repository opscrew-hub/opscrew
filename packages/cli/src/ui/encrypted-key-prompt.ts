import type { EncryptedKeyQuestion } from "@opscrew/agents";
import { OpsCrewError } from "@opscrew/core";
import type { UiPrompts } from "./prompts";

/**
 * The interactive question for the key of an encrypted file that everyone who reads it shares: the
 * key itself or the path of its key file, typed into a masked prompt. A run that plans the runner
 * twice asks once. The answer is returned to the phase and never printed.
 */
export function encryptedKeyPrompt(
  prompts: Pick<UiPrompts, "password" | "isCancel">,
): (question: EncryptedKeyQuestion) => Promise<string> {
  const answers = new Map<string, string>();
  return async ({ file, tool, keyName, text }) => {
    const known = answers.get(file);
    if (known !== undefined) return known;
    const path = `the path of your ${tool} ${text ? "key file" : keyName}`;
    const answer = await prompts.password({
      message: `The environment's runner needs the key that opens ${file}: ${text ? `its ${tool} ${keyName}, or ${path}` : path}`,
    });
    if (prompts.isCancel(answer)) {
      throw new OpsCrewError("APPROVAL_REFUSED", `You cancelled entering the key of ${file}.`, {
        hint: "Run the command again when you have the key; it continues where it stopped.",
      });
    }
    answers.set(file, answer);
    return answer;
  };
}
