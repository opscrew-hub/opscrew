import { OpsCrewError, Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { TailscalePolicyClient } from "./tailscale-api";

/** A client whose token call works and whose every other call fails with `text`. */
function client(text: string, tokenFails = false) {
  return new TailscalePolicyClient({
    credentials: { clientId: "id", clientSecret: fakeSecret("generic-password", "oauth") },
    redactor: new Redactor(),
    fetch: async (url) =>
      String(url).endsWith("/oauth/token") && !tokenFails
        ? new Response(JSON.stringify({ access_token: fakeSecret("generic-password", "access") }))
        : new Response(text, { status: 500 }),
  });
}

describe("TailscalePolicyClient: a secret at the cut of an error text", () => {
  const text = (cut: number) => `${"-".repeat(cut - 13)} ${fakeSecret("github-token", "cut")} end`;
  it.each([
    ["the token call", () => client(text(300), true).getPolicy()],
    ["reading the policy", () => client(text(300)).getPolicy()],
    ["validating the policy", () => client(text(400)).validatePolicy("{}")],
    ["writing the policy", () => client(text(300)).setPolicy("{}", "")],
  ] as const)("is masked before the text is shortened: %s", async (_, call) => {
    const error = await call().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpsCrewError);
    expect((error as OpsCrewError).message).toContain("[REDACTED");
    expect((error as OpsCrewError).message).not.toContain("ghp_");
  });
});
