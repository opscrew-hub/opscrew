import { createHash } from "node:crypto";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { fakeSecret } from "@opscrew/core/testing";
import { afterEach, describe, expect, it } from "vitest";
import { createVerifierServer } from "./server";
import { signLink } from "./sign";
import type { LinkKeys } from "./verify";

const secret = createHash("sha256")
  .update(fakeSecret("generic-password", "server-k1"))
  .digest("hex");
const NOW_MS = 1_767_225_000_000;
const EXP = NOW_MS / 1000 + 120;
const PATH = "/private-invoice-4711.pdf";
const KID = "zq7";
const keys: LinkKeys = new Map([[KID, { secret: Buffer.from(secret, "hex") }]]);
const valid = signLink({ path: PATH, exp: EXP, kid: KID, secret });

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function start(options: { noKeys?: boolean } = {}) {
  const current = options.noKeys ? undefined : keys;
  const verifier = createVerifierServer({ keys: async () => current, now: () => NOW_MS });
  await new Promise<void>((resolve) => verifier.server.listen(0, "127.0.0.1", resolve));
  close = () => new Promise((resolve) => verifier.server.close(() => resolve()));
  const { port } = verifier.server.address() as AddressInfo;
  const send = (
    method: string,
    path: string,
    headers: Record<string, string | string[]> = {},
  ): Promise<{ status: number; body: string; headers: Record<string, unknown> }> =>
    new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  return { verifier, send };
}

const forwarded = (method: string, uri: string) => ({
  "X-Forwarded-Method": method,
  "X-Forwarded-Uri": uri,
});

describe("the verifier's server", () => {
  it("answers 204 with an empty body for a valid link", async () => {
    const { send } = await start();
    const answer = await send("GET", "/verify", forwarded("GET", valid));
    expect(answer).toMatchObject({ status: 204, body: "" });
  });

  it("keeps a query Caddy leaves on /verify out of the decision", async () => {
    const { send } = await start();
    const answer = await send("GET", `/verify?${valid.split("?")[1]}`, forwarded("GET", valid));
    expect(answer.status).toBe(204);
  });

  it("answers 403 with an empty body for a refused link", async () => {
    const { send } = await start();
    const answer = await send("GET", "/verify", forwarded("POST", valid));
    expect(answer).toMatchObject({ status: 403, body: "" });
  });

  it("reads only the two forwarded headers", async () => {
    const { send } = await start();
    const answer = await send("GET", "/verify", {
      "X-Original-Uri": valid,
      "X-Original-Method": "GET",
      Cookie: "a=b",
    });
    expect(answer.status).toBe(403);
  });

  it("answers 403 when X-Forwarded-Uri is sent twice, even with a valid link in each", async () => {
    const { send } = await start();
    const answer = await send("GET", "/verify", {
      "X-Forwarded-Method": "GET",
      "X-Forwarded-Uri": [valid, valid],
    });
    expect(answer).toMatchObject({ status: 403, body: "" });
  });

  it("refuses every link while the keys file is missing or malformed", async () => {
    const { send } = await start({ noKeys: true });
    const answer = await send("GET", "/verify", forwarded("GET", valid));
    expect(answer).toMatchObject({ status: 403, body: "" });
  });

  it("answers 204 on /healthz and 404 on anything else", async () => {
    const { send } = await start();
    expect((await send("GET", "/healthz")).status).toBe(204);
    expect((await send("POST", "/verify", forwarded("GET", valid))).status).toBe(404);
    expect((await send("HEAD", "/healthz")).status).toBe(404);
    expect((await send("GET", "/verify/x", forwarded("GET", valid))).status).toBe(404);
    expect((await send("GET", "/", forwarded("GET", valid))).status).toBe(404);
    const missing = await send("GET", "/files/a.pdf");
    expect(missing).toMatchObject({ status: 404, body: "" });
  });

  it("sets the header and request timeouts", async () => {
    const { verifier } = await start();
    expect(verifier.server.headersTimeout).toBe(5000);
    expect(verifier.server.requestTimeout).toBe(10_000);
  });

  it("reports counts by reason only: no path, query or key id", async () => {
    const { verifier, send } = await start();
    await send("GET", "/verify", forwarded("GET", valid));
    await send("GET", "/verify", forwarded("GET", valid));
    await send("GET", "/verify", forwarded("DELETE", valid));
    await send("GET", "/verify", forwarded("GET", valid.replace(`kid=${KID}`, "kid=zq8")));
    const line = verifier.report();
    expect(line).toBe("links: ok=2 method=1 unknown-key=1");
    for (const leak of [PATH, "private-invoice", KID, "zq8", "exp=", String(EXP), "sig="]) {
      expect(line).not.toContain(leak);
    }
    expect(verifier.report()).toBeUndefined();
  });
});
