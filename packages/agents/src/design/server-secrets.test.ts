// Feature 122: the design summary says what the setting protects from, and what not.
import { describe, expect, it } from "vitest";
import { SERVER_SECRETS_LIMITS } from "../provision/server-secrets";
import { encryptedEnvSummary } from "./encrypted-env";
import { releaseSummary } from "./no-runner";
import { serverSecretsSummary } from "./server-secrets";

const environment = { deploySource: { from: "main" as const }, runner: "server" as const };

describe("the design summary of deploy secrets on the app's server (122)", () => {
  it("shows the limits for a plan with the setting, and nothing for another", () => {
    const lines = serverSecretsSummary({ environment: { ...environment, secrets: "server" } });
    for (const limit of SERVER_SECRETS_LIMITS) expect(lines).toContain(limit);
    expect(serverSecretsSummary({ environment })).toEqual([]);
    expect(serverSecretsSummary({})).toEqual([]);
  });

  it("says of an environment without a runner what stands in place of the runner's limit (123)", () => {
    const none = { ...environment, runner: "none" as const, secrets: "server" as const };
    const lines = serverSecretsSummary({ environment: none }).join("\n");
    expect(lines).toContain("It doesn't stop the code you release from reading them");
    expect(lines).not.toContain("the server's runner");
    const release = releaseSummary({ environment: none }).join("\n");
    expect(release).toContain("OpsCrew writes no pipeline that deploys");
    expect(release).toContain("goes on deploying each push until its file and its runner are gone");
    expect(release).toContain(
      "scanned for known vulnerabilities where `opscrew release` builds it",
    );
    expect(releaseSummary({ environment })).toEqual([]);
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
