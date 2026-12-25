/** The key of an app that reaches its bucket with an S3 client, over Google's API (feature 109). */
import type { FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { createGcpConnector } from "./connector";

const ACCOUNT = "files-shop-prod-1a2b3c@acme-1234.iam.gserviceaccount.com";
const secretText = () => ["not", "a", "real", "one", "x".repeat(20)].join("-");

function connect(answer: (method: string, url: URL, body: unknown) => Response) {
  const calls: { method: string; url: URL; body: unknown }[] = [];
  const literals: string[] = [];
  const waits: number[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
    calls.push({ method, url, body });
    return answer(method, url, body);
  };
  const connector = createGcpConnector({
    env: { GOOGLE_CLOUD_PROJECT: "acme-1234", GOOGLE_OAUTH_ACCESS_TOKEN: "synthetic" },
    fetch,
    redactor: {
      redact: (text: string) => literals.reduce((all, one) => all.replaceAll(one, "***"), text),
      addLiteral: (text: string) => void literals.push(text),
    },
    sleep: async (ms: number) => void waits.push(ms),
  } as unknown as Parameters<typeof createGcpConnector>[0]);
  const keys = connector.fileKeys?.({
    appName: "shop",
    environment: "prod",
    account: ACCOUNT,
    idVariable: "AWS_ACCESS_KEY_ID",
  });
  if (keys === undefined) throw new Error("the connector has no fileKeys");
  return { keys, calls, literals, waits };
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

describe("109 the key of an app's bucket on Google Cloud", () => {
  it("lists the account's own keys, page after page", async () => {
    const { keys, calls } = connect((_method, url) =>
      url.searchParams.get("pageToken") === null
        ? json({
            nextPageToken: "2",
            items: [{ accessId: "GOOG1A", timeCreated: "2026-12-01T00:00:00Z", state: "ACTIVE" }],
          })
        : json({
            items: [{ accessId: "GOOG1B", timeCreated: "2026-12-02T00:00:00Z", state: "INACTIVE" }],
          }),
    );
    expect(await keys.list()).toEqual([
      { id: "GOOG1A", createdAt: "2026-12-01T00:00:00Z", active: true },
      { id: "GOOG1B", createdAt: "2026-12-02T00:00:00Z", active: false },
    ]);
    expect(calls[0]?.url.pathname).toBe("/storage/v1/projects/acme-1234/hmacKeys");
    expect(calls[0]?.url.searchParams.get("serviceAccountEmail")).toBe(ACCOUNT);
  });

  it("makes one, and hides its secret from then on", async () => {
    const secret = secretText();
    const { keys, literals } = connect(() =>
      json({ metadata: { accessId: "GOOG1NEW", state: "ACTIVE" }, secret }),
    );
    expect(await keys.make()).toEqual({ id: "GOOG1NEW", secret });
    expect(literals).toContain(secret);
  });

  it("waits for an account that was just made", async () => {
    let tries = 0;
    const { keys, waits } = connect(() => {
      tries += 1;
      return tries < 3
        ? json({ error: { message: "Service account does not exist." } }, 404)
        : json({ metadata: { accessId: "GOOG1NEW" }, secret: secretText() });
    });
    expect((await keys.make()).id).toBe("GOOG1NEW");
    expect(waits).toHaveLength(2);
  });

  it("shows no part of an answer that may hold the secret", async () => {
    const secret = secretText();
    const { keys } = connect(() => json({ metadata: {}, secret }));
    const error = await keys.make().catch((one: Error) => one);
    expect(String(error)).toMatch(/didn't make a key/);
    expect(String(error)).not.toContain(secret);
  });

  it("says that the organisation forbids such keys, and the ways out", async () => {
    const { keys, waits } = connect(() =>
      json(
        { error: { message: "Constraint constraints/storage.restrictAuthTypes violated" } },
        412,
      ),
    );
    await expect(keys.make()).rejects.toMatchObject({
      message: expect.stringMatching(/organi[sz]ation.*restrictAuthTypes/),
      hint: expect.stringMatching(/s3Key=false.*keepExternalServices\.s3: true/s),
    });
    expect(waits).toEqual([]);
  });

  it("names the permission that is missing", async () => {
    const { keys } = connect(() => json({ error: { message: "denied" } }, 403));
    await expect(keys.make()).rejects.toMatchObject({
      hint: expect.stringContaining("storage.hmacKeys.create"),
    });
  });

  it("turns a key off before it deletes it, and takes one that is gone as deleted", async () => {
    const { keys, calls } = connect((method) =>
      method === "PUT" ? json({ state: "INACTIVE" }) : new Response(null, { status: 204 }),
    );
    await keys.remove("GOOG1OLD");
    expect(calls.map(({ method, body }) => [method, body])).toEqual([
      ["PUT", { state: "INACTIVE" }],
      ["DELETE", undefined],
    ]);
    expect(calls[1]?.url.pathname).toMatch(/\/hmacKeys\/GOOG1OLD$/);
    const gone = connect(() => json({}, 404));
    await expect(gone.keys.remove("GOOG1OLD")).resolves.toBeUndefined();
  });

  it("reads which key the app has from its own secret, and none before there is one", async () => {
    const stored = connect(() =>
      json({ payload: { data: Buffer.from("GOOG1A").toString("base64") } }),
    );
    expect(await stored.keys.stored()).toBe("GOOG1A");
    expect(stored.calls[0]?.url.pathname).toContain("opscrew_shop_prod_AWS_ACCESS_KEY_ID");
    expect(await connect(() => json({}, 404)).keys.stored()).toBeUndefined();
  });
});
