// Feature 122: the design summary says what the setting protects from, and what not.
import { describe, expect, it } from "vitest";
import { SERVER_SECRETS_LIMITS } from "../provision/server-secrets";
import { encryptedEnvSummary } from "./encrypted-env";
import { serverSecretsSummary } from "./server-secrets";

const environment = { deploySource: { from: "main" as const }, runner: "server" as const };

describe("the design summary of deploy secrets on the app's server (122)", () => {
  it("shows the limits for a plan with the setting, and nothing for another", () => {
    const lines = serverSecretsSummary({ environment: { ...environment, secrets: "server" } });
    for (const limit of SERVER_SECRETS_LIMITS) expect(lines).toContain(limit);
    expect(serverSecretsSummary({ environment })).toEqual([]);
    expect(serverSecretsSummary({})).toEqual([]);
  });

  it("no longer says that the Git host holds the values OpsCrew makes", () => {
    const file = { ...environment, encryptedEnvFile: "secrets.env" };
    const said = (secrets?: "server") =>
      encryptedEnvSummary({
        environment: { ...file, ...(secrets === undefined ? {} : { secrets }) },
      }).lines.join();
    expect(said()).toContain("The Git host still holds");
    expect(said("server")).not.toContain("still holds");
  });
});
