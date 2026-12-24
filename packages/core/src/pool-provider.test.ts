import type { CreatedServer, FetchLike } from "@opscrew/contracts";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { OpsCrewError } from "./errors";
import {
  createOnce,
  DeleteSteps,
  inBatches,
  isPoolRefusal,
  OutsidePool,
  PoolClient,
  type PoolClientOptions,
  PoolRequestError,
  publicKeyOfName,
  publicKeyOfNobody,
  quietly,
  requireAsked,
  serverMayExist,
} from "./pool-provider";
import { Redactor } from "./redact";
import { fakeSecret } from "./testing";

const SECRET = fakeSecret("hcloud-token", "pool client");
const thing = z.object({ id: z.number() });

interface Sent {
  method: string;
  url: string;
  headers: Headers;
  body: string | undefined;
}

function clientOf(answers: (Response | Error)[], options: Partial<PoolClientOptions> = {}) {
  const sent: Sent[] = [];
  const slept: number[] = [];
  const redactor = new Redactor();
  redactor.addLiteral(SECRET, "POOL_TOKEN");
  const fetch: FetchLike = async (input, init) => {
    sent.push({
      method: init?.method ?? "GET",
      url: String(input),
      headers: new Headers(init?.headers),
      body: init?.body === undefined ? undefined : String(init.body),
    });
    const answer = answers.shift();
    if (answer === undefined) throw new Error("no answer left");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const client = new PoolClient({
    provider: "Acme",
    baseUrl: "https://api.acme.example/v1",
    headers: () => ({ "X-Token": SECRET }),
    credentialHint: "Make another key.",
    statusPage: "https://status.acme.example",
    redactor,
    readError: (body) => {
      const { type, message } = body as { type?: string; message?: string };
      return { code: type, message };
    },
    fetch,
    sleep: async (ms) => {
      slept.push(ms);
    },
    version: "1.2.3",
    ...options,
  });
  return { client, sent, slept };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const failed = async (promise: Promise<unknown>): Promise<PoolRequestError> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PoolRequestError) return error;
    throw error;
  }
  throw new Error("it went through");
};

describe("PoolClient", () => {
  it("sends the credential, a query and JSON, and returns the answer with its headers", async () => {
    const { client, sent } = clientOf([
      json(
        200,
        { id: 7, more: true },
        { "x-total-count": "3", date: "Thu, 24 Dec 2026 10:00:00 GMT" },
      ),
    ]);
    const { data, headers } = await client.send("POST", "/servers", thing, {
      query: { zone: "a 1" },
      body: { name: "web-2" },
    });
    expect(data).toEqual({ id: 7 });
    expect(headers.get("x-total-count")).toBe("3");
    expect(client.answeredAt).toBe("2026-12-24T10:00:00.000Z");
    expect(sent[0]).toMatchObject({
      method: "POST",
      url: "https://api.acme.example/v1/servers?zone=a+1",
      body: '{"name":"web-2"}',
    });
    expect(sent[0]?.headers.get("x-token")).toBe(SECRET);
    expect(sent[0]?.headers.get("content-type")).toBe("application/json");
    expect(sent[0]?.headers.get("user-agent")).toBe("opscrew/1.2.3");
  });

  it("sends a request's own headers with the credential", async () => {
    const { client, sent } = clientOf([json(200, { id: 1 })]);
    await client.send("GET", "/servers", thing, { headers: { "X-Cursor": "abc" } });
    expect(sent[0]?.headers.get("x-cursor")).toBe("abc");
    expect(sent[0]?.headers.get("x-token")).toBe(SECRET);
  });

  it("sends plain text as it is", async () => {
    const { client, sent } = clientOf([new Response(null, { status: 204 })]);
    await client.send("PATCH", "/user_data/cloud-init", z.undefined(), { text: "#cloud-config\n" });
    expect(sent[0]?.body).toBe("#cloud-config\n");
    expect(sent[0]?.headers.get("content-type")).toBe("text/plain");
  });

  it("says a refusal with its status and the provider's code, without a secret", async () => {
    const { client } = clientOf([
      json(403, { type: "permissions_denied", message: `${SECRET} may not.\n Ask.` }),
    ]);
    const error = await failed(client.send("POST", "/servers", thing, { body: {} }));
    expect(error).toMatchObject({
      code: "PROVIDER_ERROR",
      status: 403,
      apiCode: "permissions_denied",
      refused: true,
      hint: "Make another key.",
    });
    // The agents read `HTTP 403` out of it: a token that can only read.
    expect(error.message).toMatch(
      /^Acme API request POST \/servers failed \(HTTP 403\): .* may not\. Ask\.$/,
    );
    expect(error.message).not.toContain(SECRET);
    expect(isPoolRefusal(error)).toBe(true);
  });

  it("says that the credential is wrong for a 401, and reads an answer that isn't JSON", async () => {
    const { client } = clientOf([
      new Response("<html>", { status: 401, statusText: "Unauthorized" }),
    ]);
    expect(await failed(client.read("/servers", thing))).toMatchObject({
      code: "CREDENTIALS_INVALID",
      message: "Acme API request GET /servers failed (HTTP 401): Unauthorized.",
      hint: "Make another key.",
    });
  });

  it("gives the provider's own advice where the status alone would mislead", async () => {
    const hint = "Ask for a higher quota.";
    const { client } = clientOf([json(403, { type: "quotas_exceeded" })], {
      readError: () => ({ code: "quotas_exceeded", hint }),
    });
    expect(await failed(client.send("POST", "/servers", thing, { body: {} }))).toMatchObject({
      apiCode: "quotas_exceeded",
      hint,
    });
  });

  it("repeats a read after a server error, and never a change: it may have been made", async () => {
    const read = clientOf([json(503, {}), new Error("reset"), json(200, { id: 1 })]);
    expect(await read.client.read("/servers/1", thing)).toEqual({ id: 1 });
    expect(read.slept).toEqual([1000, 2000]);

    for (const answer of [json(502, {}), new Error("reset"), json(200, { id: "x" })]) {
      const { client, sent } = clientOf([answer]);
      const error = await failed(client.send("POST", "/servers", thing, { body: {} }));
      expect(error.refused).toBe(false);
      expect(sent).toHaveLength(1);
    }
  });

  it("asks for the credential's headers before each request", async () => {
    let asked = 0;
    const { client, sent } = clientOf([json(200, { id: 1 }), json(200, { id: 2 })], {
      headers: async () => ({ Authorization: `Bearer ${++asked}` }),
    });
    await client.read("/a", thing);
    await client.read("/b", thing);
    expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
      "Bearer 1",
      "Bearer 2",
    ]);
  });
});

describe("createOnce", () => {
  const refused = new PoolRequestError("PROVIDER_ERROR", "taken", { status: 409 });
  const lost = new PoolRequestError("PROVIDER_ERROR", "lost");
  const run = async (error: Error, finds: (string | Error | undefined)[]) => {
    const slept: number[] = [];
    const outcome = await createOnce({
      create: async () => {
        throw error;
      },
      find: async () => {
        const found = finds.shift();
        if (found instanceof Error) throw found;
        return found;
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
    }).catch((caught: unknown) => caught);
    return { outcome, slept, left: finds.length };
  };

  it("looks once after a refusal and three times after a lost answer, then passes it on", async () => {
    expect(await run(refused, ["found"])).toEqual({ outcome: "found", slept: [], left: 0 });
    expect(await run(refused, [undefined, "late"])).toEqual({
      outcome: refused,
      slept: [],
      left: 1,
    });
    expect(await run(lost, [undefined, "found"])).toMatchObject({ outcome: "found", left: 0 });
    expect(await run(lost, [undefined, undefined, undefined, "late"])).toEqual({
      outcome: lost,
      slept: [5000, 5000, 5000],
      left: 1,
    });
  });

  // A caller frees the name after a refused create, so it must never take a refused look for one.
  it("never passes on what a look was answered instead", async () => {
    const limited = new PoolRequestError("PROVIDER_ERROR", "too many", { status: 429 });
    const denied = new PoolRequestError("PROVIDER_ERROR", "denied", { status: 403 });
    const unclear = new OpsCrewError("PROVIDER_ERROR", "the list changed while it was read");
    expect((await run(lost, [limited, denied, unclear])).outcome).toBe(lost);
    expect(await run(lost, [limited, "found"])).toMatchObject({ outcome: "found", left: 0 });
    expect((await run(refused, [denied])).outcome).toBe(refused);
    expect((await run(lost, [new TypeError("a bug")])).outcome).toBeInstanceOf(TypeError);
  });
});

describe("DeleteSteps", () => {
  const refusal = (status: number, apiCode?: string) =>
    new PoolRequestError("PROVIDER_ERROR", `refused ${status}`, { status, apiCode });
  const run = async (...errors: Error[]) => {
    const steps = new DeleteSteps(["busy"]);
    for (const error of errors) {
      await steps.run(async () => {
        throw error;
      });
    }
    return steps.problem;
  };

  it("goes on after each step, and keeps what waiting won't change", async () => {
    const lost = new PoolRequestError("PROVIDER_ERROR", "lost");
    const denied = refusal(403, "denied");
    expect(await run()).toBeUndefined();
    // Gone already, or not yet possible: the next delete goes on.
    expect(await run(refusal(404), refusal(409, "busy"))).toBeUndefined();
    expect(await run(refusal(409, "other"))).toMatchObject({ status: 409 });
    expect(await run(lost)).toBe(lost);
    expect(await run(lost, denied, refusal(400))).toBe(denied);
  });

  it("stops at an error that isn't the provider's answer", async () => {
    await expect(run(new TypeError("a bug"))).rejects.toThrow("a bug");
  });
});

describe("publicKeyOfNobody", () => {
  it("is another OpenSSH public key each time", () => {
    const [type, key = "", comment] = publicKeyOfNobody("shop-web-2").split(" ");
    expect([type, comment]).toEqual(["ssh-ed25519", "shop-web-2"]);
    const blob = Buffer.from(key, "base64");
    // A length, the type, a length, and 32 bytes of the key.
    expect(blob).toHaveLength(4 + 11 + 4 + 32);
    expect(blob.subarray(4, 15).toString()).toBe("ssh-ed25519");
    expect(publicKeyOfNobody("shop-web-2").split(" ")[1]).not.toBe(key);
  });
});

describe("publicKeyOfName", () => {
  it("is the same OpenSSH public key each time for one name, and another for each name", () => {
    const line = publicKeyOfName("shop-web-2");
    const [type, key = "", comment] = line.split(" ");
    expect([type, comment]).toEqual(["ssh-ed25519", "shop-web-2"]);
    const blob = Buffer.from(key, "base64");
    expect(blob).toHaveLength(4 + 11 + 4 + 32);
    expect(blob.subarray(0, 19)).toEqual(
      Buffer.from(publicKeyOfNobody("x").split(" ")[1] ?? "", "base64").subarray(0, 19),
    );
    expect(publicKeyOfName("shop-web-2")).toBe(line);
    expect(publicKeyOfName("shop-web-22").split(" ")[1]).not.toBe(key);
  });
});

describe("a server that may exist", () => {
  it("says until when OpsCrew makes no second one, or who has to look", () => {
    const madeAt = "2026-12-24T12:30:00.000Z";
    const held = serverMayExist("Acme", "web-2", { name: "shop-web-2", madeAt });
    expect(held.message).toContain("Acme may have made the server web-2 already");
    expect(held.hint).toContain(`shop-web-2 was made at ${madeAt}. A quarter of an hour`);
    const renamed = serverMayExist("Acme", "web-2", { name: "mine", madeAt: undefined });
    expect(renamed.hint).toContain("delete the SSH key mine");
  });
});

describe("quietly", () => {
  it("lets a refusal and a lost answer pass, and nothing else", async () => {
    await quietly(async () => {
      throw new PoolRequestError("PROVIDER_ERROR", "no", { status: 409 });
    });
    const broken = new OpsCrewError("PROVIDER_ERROR", "an answer that can't be relied on");
    await expect(quietly(() => Promise.reject(broken))).rejects.toBe(broken);
  });
});

describe("the server that was asked for", () => {
  const server: CreatedServer = {
    kind: "server",
    id: "1",
    name: "web-2",
    serverType: "s1",
    location: "here",
    createdAt: "2026-12-24T10:00:00.000Z",
    ready: true,
  };
  it("is one of the same type and location", () => {
    expect(requireAsked("Acme", server, { name: "web-2", serverType: "s1" }, "here")).toBe(server);
    for (const [serverType, location] of [
      ["s2", "here"],
      ["s1", "there"],
    ] as const) {
      expect(() => requireAsked("Acme", server, { name: "web-2", serverType }, location)).toThrow(
        /already has a server web-2 at Acme, a s1 in here, not a/,
      );
    }
  });
});

describe("inBatches", () => {
  it("runs a few at a time and keeps the order", async () => {
    let running = 0;
    let most = 0;
    const out = await inBatches([5, 1, 3, 2, 4], 2, async (item) => {
      running += 1;
      most = Math.max(most, running);
      await Promise.resolve();
      running -= 1;
      return item * 2;
    });
    expect(out).toEqual([10, 2, 6, 4, 8]);
    expect(most).toBe(2);
  });
});

describe("OutsidePool", () => {
  const words = {
    token: "POOL_TOKEN",
    app: "shop",
    environment: "prod",
    poolId: "0a1b2c3d4e5f",
    marks: "tags",
    fix: "Make another key.",
  };

  it("is no reason while nothing was found", () => {
    expect(new OutsidePool().reason(words)).toBeUndefined();
  });

  it("names what is there once, ten at most, and every namesake", () => {
    const found = new OutsidePool();
    found.add({ what: "server", id: 1, name: "db" });
    found.add({ what: "server", id: 1, name: "db" });
    found.add({ what: "address", id: "ip-1" });
    found.add({ what: "zone", name: "shop.example" });
    expect(found.reason(words)).toBe(
      "POOL_TOKEN reaches more than the servers of this pool: server db (id 1), address ip-1 and zone shop.example. Whoever has it could change or delete them. Make another key.",
    );
    for (let i = 2; i < 12; i += 1) found.add({ what: "server", id: i, name: `s${i}` });
    for (let i = 20; i < 32; i += 1) found.add({ what: "server", id: i, name: `web-${i}` }, true);
    const reason = found.reason(words) ?? "";
    expect(reason).toContain("server s8 (id 8) and 3 more. Whoever");
    expect(reason).toContain(
      "web-30 (id 30) and server web-31 (id 31) with the tags of shop (prod)",
    );
    expect(reason).toContain("without the id of this pool (0a1b2c3d4e5f)");
  });
});

it("PoolRequestError is an error of OpsCrew's", () => {
  expect(new PoolRequestError("PROVIDER_ERROR", "x")).toBeInstanceOf(OpsCrewError);
});
