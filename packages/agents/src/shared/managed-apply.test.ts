import { fakeSecret } from "@opscrew/core/testing";
import { expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { requireManagedApplySucceeded } from "./managed-apply";

it("masks the engine's log before it takes its last lines, a key's without its first line too", async () => {
  const lines = fakeSecret("private-key-pem", "managed").split("\n").slice(1);
  const failed = requireManagedApplySucceeded(await createTestPhaseDeps(), {
    provider: "AWS",
    auditPrefix: "aws",
    operation: "provision",
    appName: "shop",
    planHash: "a".repeat(64),
    result: { ok: false, outputs: {}, log: lines.join("\n") },
  });
  const error = (await failed.catch((e: unknown) => e)) as Error;
  expect(error.message).toContain("[REDACTED:private-key-line]");
  for (const line of lines.slice(0, -1)) expect(error.message).not.toContain(line);
});
