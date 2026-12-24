/** What an infrastructure state file holds, read without the engine. */
import { readTextIfExists } from "@opscrew/core";
import { z } from "zod";

/** Just enough of a state file to tell empty, plain and OpenTofu-encrypted state apart. */
export const StateFileSchema = z.looseObject({
  resources: z.array(z.unknown()).optional(),
  encrypted_data: z.string().optional(),
  encryption_version: z.string().optional(),
});

/** True when the state file is missing, blank or holds no resources (OpenTofu-encrypted is not). */
export async function stateHoldsNothing(statePath: string): Promise<boolean> {
  const text = await readTextIfExists(statePath);
  if (text === undefined || text.trim() === "") return true;
  try {
    const parsed = StateFileSchema.safeParse(JSON.parse(text));
    return (
      parsed.success && parsed.data.resources !== undefined && parsed.data.resources.length === 0
    );
  } catch {
    return false;
  }
}
