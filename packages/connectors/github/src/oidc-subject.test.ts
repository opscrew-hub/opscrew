import { fakeFetch as coreFakeFetch, type FakeReply, fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { GITHUB_API } from "./github";
import { GitHubClient } from "./index";

const PATH = "/repos/acme/shop/actions/oidc/customization/sub";

const reading = (reply: FakeReply) => {
  const { fetch, calls } = coreFakeFetch({ [`GET ${PATH}`]: reply }, { base: GITHUB_API });
  const client = new GitHubClient({ token: fakeSecret("github-token"), fetch });
  return { calls, subject: client.oidcSubject("acme", "shop") };
};

describe("oidcSubject", () => {
  it("reads the form with ids and the one without", async () => {
    const { calls, subject } = reading({
      body: {
        use_default: true,
        use_immutable_subject: true,
        sub_claim_prefix: "repo:acme@12/shop@34",
      },
    });
    expect(await subject).toEqual({ immutable: true, prefix: "repo:acme@12/shop@34" });
    expect(calls.map(({ path }) => path)).toEqual([PATH]);
    const older = { use_default: true, use_immutable_subject: false };
    const { subject: before } = reading({ body: { ...older, sub_claim_prefix: "repo:acme/shop" } });
    expect(await before).toEqual({ immutable: false, prefix: "repo:acme/shop" });
  });

  it("names the claims of a format of the repository's own, also one GitHub doesn't list", async () => {
    const keys = ["repo", "job_workflow_ref"];
    expect(
      await reading({ body: { use_default: false, include_claim_keys: keys } }).subject,
    ).toEqual({ claimKeys: keys, immutable: false });
    expect(await reading({ body: { use_default: false } }).subject).toEqual({
      claimKeys: [],
      immutable: false,
    });
  });

  it("is unknown when GitHub doesn't show it to the token", async () => {
    for (const status of [403, 404]) {
      expect(await reading({ status, body: { message: "Not Found" } }).subject).toBeUndefined();
    }
  });

  it("refuses an answer of another shape", async () => {
    await expect(reading({ body: { sub_claim_prefix: "repo:acme/shop" } }).subject).rejects.toThrow(
      "token subject of acme/shop",
    );
    await expect(
      reading({ body: { use_default: false, include_claim_keys: ['a"b'] } }).subject,
    ).rejects.toThrow("token subject of acme/shop");
  });
});

describe("getRepo", () => {
  it("says which repository it is, by its ids and its name now", async () => {
    const { fetch } = coreFakeFetch(
      {
        "GET /repos/acme/shop": {
          body: {
            default_branch: "main",
            private: true,
            full_name: "acme/store",
            id: 34,
            owner: { id: 12, login: "acme" },
            created_at: "2026-08-01T10:00:00Z",
          },
        },
      },
      { base: GITHUB_API },
    );
    const client = new GitHubClient({ token: fakeSecret("github-token"), fetch });
    expect((await client.getRepo("acme", "shop")).identity).toEqual({
      fullName: "acme/store",
      id: 34,
      ownerId: 12,
      createdAt: "2026-08-01T10:00:00Z",
    });
  });
});
