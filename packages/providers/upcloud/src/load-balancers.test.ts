import { Redactor } from "@opscrew/core";
import { fakeToken } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { UPCLOUD_API_URL, UpcloudClient } from "./client";
import { upcloudLoadBalancerApi } from "./load-balancers";

// The answers below have the form of UpCloud's published API
// (developers.upcloud.com/api/1.3/upcloud-openapi.json, `/load-balancer`).

const LB = "0a1b2c3d-1111-4222-8333-444444444444";
const BUNDLE = "0b1b2c3d-1111-4222-8333-444444444444";
const BUNDLES = "/load-balancer/certificate-bundles";
/** Stand for the certificate and its key: nothing here reads them. */
const CERTIFICATE = "the origin certificate";
const KEY = fakeToken("{{hex:64}}", "lb-key");

interface Call {
  method: string;
  path: string;
  query: string;
  body: Record<string, unknown> | undefined;
}

/** An API of answers by `METHOD /path`; a list of them is answered one after the other. */
function api(answers: Record<string, unknown[]>) {
  const calls: Call[] = [];
  const waits: number[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.href.split("?")[0]?.slice(UPCLOUD_API_URL.length) ?? "";
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, query: url.search, body });
    const left = answers[`${method} ${path}`];
    const answer = left !== undefined && left.length > 1 ? left.shift() : left?.[0];
    if (answer === undefined) {
      return Response.json({ error: { error_code: "NOT_FOUND" } }, { status: 404 });
    }
    return answer instanceof Response ? answer.clone() : Response.json(answer);
  };
  const redactor = new Redactor();
  const client = new UpcloudClient({
    token: fakeToken("{{hex:32}}", "lb-token"),
    redactor,
    fetch,
    now: () => 0,
  });
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  return { calls, waits, redactor, balancers: upcloudLoadBalancerApi(client, sleep, redactor) };
}

const member = (name: string, status: string, check_status: string) => ({
  member_id: 101,
  name,
  status,
  check_status,
});

describe("the health of an UpCloud load balancer's members", () => {
  const health = (state: string, members: unknown[]) =>
    api({
      [`GET /load-balancer/${LB}`]: [{ uuid: LB, operational_state: state }],
      [`GET /load-balancer/${LB}/metrics`]: [
        // The backend without a server comes along with the servers'.
        {
          frontends: [],
          backends: [
            { name: "closed", members: [] },
            { name: "web", members },
          ],
        },
      ],
    }).balancers.health(LB);

  it("is good once UpCloud's own check of every server passes", async () => {
    const both = [member("app", "up", "passing"), member("web2", "up", "passing")];
    expect(await health("running", both)).toEqual({
      id: LB,
      status: "running",
      allHealthy: true,
      targets: [
        { targetId: "app", healthy: true, status: "passing" },
        { targetId: "web2", healthy: true, status: "passing" },
      ],
    });
    expect((await health("pending", both)).allHealthy).toBe(false);
    expect((await health("running", [])).allHealthy).toBe(false);
  });

  it("isn't good while a server is down, and waits for one nobody has checked yet", async () => {
    const target = async (status: string, check: string) => {
      const { allHealthy, targets } = await health("running", [member("web2", status, check)]);
      expect(allHealthy).toBe(false);
      return targets[0]?.status;
    };
    expect(await target("down", "failed")).toBe("down");
    expect(await target("up", "failed")).toBe("failed");
    expect(await target("maint", "passing")).toBe("maint");
    for (const [status, check] of [
      ["up", "checking"],
      ["down", "checking"],
      ["unknown", "unknown"],
    ] as const) {
      expect(await target(status, check)).toBe("unknown");
    }
  });

  it("refuses an id that isn't one before it asks UpCloud", async () => {
    const { balancers, calls } = api({});
    await expect(balancers.health("../server")).rejects.toThrow(
      /not an UpCloud load balancer's UUID/,
    );
    expect(calls).toEqual([]);
  });
});

describe("the certificate of an UpCloud load balancer", () => {
  const upload = { name: "shop-lb-origin", certificate: CERTIFICATE, privateKey: KEY };
  const bundle = (operational_state: string) => ({ uuid: BUNDLE, operational_state });

  it("is made as a bundle named after it, and waited for", async () => {
    const { balancers, calls, waits } = api({
      [`GET ${BUNDLES}`]: [[]],
      [`POST ${BUNDLES}`]: [bundle("pending")],
      [`GET ${BUNDLES}/${BUNDLE}`]: [bundle("pending"), bundle("idle")],
    });
    expect(await balancers.uploadCertificate?.(upload)).toEqual({
      id: BUNDLE,
      name: "shop-lb-origin",
    });
    expect(waits).toHaveLength(2);
    const made = calls.find(({ method }) => method === "POST")?.body;
    const fingerprint = ((made?.labels ?? []) as { value: string }[])[0]?.value ?? "";
    expect(made).toMatchObject({
      name: `shop-lb-origin-${fingerprint.slice(0, 8)}`,
      type: "manual",
      certificate: Buffer.from(`${CERTIFICATE}\n`).toString("base64"),
      private_key: Buffer.from(`${KEY}\n`).toString("base64"),
    });
    // The list was asked for this very certificate only.
    expect(calls[0]?.query).toContain(fingerprint);
  });

  it("names a long app's bundle within UpCloud's 64 characters", async () => {
    const { balancers, calls } = api({
      [`GET ${BUNDLES}`]: [[]],
      [`POST ${BUNDLES}`]: [bundle("idle")],
    });
    await balancers.uploadCertificate?.({ ...upload, name: `${"a.b".repeat(30)}-lb-origin` });
    expect(calls.at(-1)?.body?.name).toMatch(/^[a-zA-Z0-9_-]{64}$/);
  });

  it("is the one an earlier run made, so nothing is uploaded twice", async () => {
    const { balancers, calls } = api({ [`GET ${BUNDLES}`]: [[bundle("idle")]] });
    expect(await balancers.uploadCertificate?.(upload)).toMatchObject({ id: BUNDLE });
    expect(calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("never shows its key, not even when UpCloud's refusal repeats it", async () => {
    const encoded = Buffer.from(`${KEY}\n`).toString("base64");
    const { balancers } = api({
      [`GET ${BUNDLES}`]: [[]],
      [`POST ${BUNDLES}`]: [
        Response.json(
          {
            title: "Invalid request",
            detail: "The bundle is not valid.",
            invalid_params: [{ name: "private_key", reason: `cannot read ${encoded}` }],
          },
          { status: 400 },
        ),
      ],
    });
    const error = await balancers.uploadCertificate?.(upload).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );
    expect(error?.message).toContain("Invalid request; The bundle is not valid.; private_key:");
    expect(error?.message).not.toContain(encoded);
  });

  it("says so when UpCloud doesn't take it", async () => {
    const { balancers } = api({
      [`GET ${BUNDLES}`]: [[]],
      [`POST ${BUNDLES}`]: [bundle("pending")],
      [`GET ${BUNDLES}/${BUNDLE}`]: [bundle("pending")],
    });
    await expect(balancers.uploadCertificate?.(upload)).rejects.toThrow(
      'UpCloud did not take the certificate "shop-lb-origin" (status: pending).',
    );
  });

  it("is deleted by its UUID, and gone is as good as deleted", async () => {
    const there = api({ [`DELETE ${BUNDLES}/${BUNDLE}`]: [new Response(null, { status: 204 })] });
    expect(await there.balancers.deleteCertificate?.(BUNDLE)).toBe(true);
    expect(await api({}).balancers.deleteCertificate?.(BUNDLE)).toBe(false);
    const named = api({});
    expect(await named.balancers.deleteCertificate?.("shop-lb-origin")).toBe(false);
    expect(named.calls).toEqual([]);
    const used = api({
      [`DELETE ${BUNDLES}/${BUNDLE}`]: [
        Response.json({ title: "Certificate bundle is in use" }, { status: 409 }),
      ],
    });
    await expect(used.balancers.deleteCertificate?.(BUNDLE)).rejects.toThrow(/is in use/);
  });
});
