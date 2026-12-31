import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps } from "../testing";
import { endpointCheck } from "./managed-address";

const APP = "https://shop.example.com/up";

describe("endpointCheck", () => {
  async function check(fetch: FetchLike) {
    const deps = { ...(await createTestPhaseDeps()), fetch };
    return endpointCheck(deps, "aws-https-endpoint", APP);
  }

  it("passes any answer below 400, after the app's own redirects", async () => {
    const answers = async (input: string | URL | Request) =>
      String(input) === APP
        ? new Response(null, { status: 302, headers: { location: "/en/up" } })
        : new Response("ok");
    expect(await check(answers)).toEqual({
      id: "aws-https-endpoint",
      ok: true,
      detail: `${APP} responded HTTP 200`,
    });
    expect(await check(async () => new Response("no", { status: 503 }))).toMatchObject({
      ok: false,
      detail: `${APP} responded HTTP 503`,
    });
    const down = check(async () => {
      throw new Error("connect ETIMEDOUT");
    });
    expect(await down).toMatchObject({
      ok: false,
      detail: `${APP} probe failed: connect ETIMEDOUT`,
    });
  });

  it("says that nobody asked the app where Cloudflare Access's login page answers (#756)", async () => {
    const location = "https://acme.cloudflareaccess.com/cdn-cgi/access/login/shop.example.com";
    const login = async () => new Response(null, { status: 302, headers: { location } });
    expect(await check(login)).toEqual({
      id: "aws-https-endpoint",
      ok: true,
      detail: `${APP} sends a visitor without a login to Cloudflare Access, so the app itself couldn't be asked from outside.`,
      login: true,
    });
  });
});
